package com.yiyi.cloud_phone.cast;

import com.yiyi.cloud_phone.ServerUrl;
import com.yiyi.cloud_phone.ServerTls;

import android.net.Uri;
import android.os.Handler;
import android.os.Looper;

import com.yiyi.cloud_phone.SessionCookieHelper;

import java.util.concurrent.atomic.AtomicBoolean;

final class CastWebSocketSession {
    interface Listener {
        void onOpen();

        void onStreamReady();

        void onClosed(String reason);

        void onFailure(String message);
    }

    private static final byte[] MAGIC_INITIAL = "scrcpy_initial".getBytes();
    private static final byte[] MAGIC_MESSAGE = "scrcpy_message".getBytes();
    private static final byte[] MAGIC_AUDIO = "scrcpy_audio".getBytes();

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final AnnexBH264Decoder decoder;
    private volatile okhttp3.WebSocket socket;
    private volatile long generation;
    private Listener listener;
    private final AtomicBoolean streamReadySent = new AtomicBoolean(false);

    CastWebSocketSession(AnnexBH264Decoder decoder) {
        this.decoder = decoder;
    }

    static String buildUrl(String host, int port, String serial) {
        return ServerUrl.wsUrl(host, port, "/api/devices/" + Uri.encode(serial) + "/cast/ws");
    }

    void connect(
            okhttp3.OkHttpClient client,
            String host,
            int port,
            String url,
            byte[] streamParams,
            Listener listener
    ) {
        if (socket != null) {
            this.listener = listener;
            return;
        }
        this.listener = listener;
        final long id = ++generation;
        streamReadySent.set(false);
        okhttp3.Request.Builder builder = new okhttp3.Request.Builder().url(url);
        SessionCookieHelper.attach(builder, host, port);
        okhttp3.Request request = builder.build();
        okhttp3.OkHttpClient endpointClient;
        try {
            endpointClient = ServerTls.webSocketClient(client, request);
        } catch (java.io.IOException error) {
            notifyFailure(error.getMessage(), id);
            return;
        }
        socket = endpointClient.newWebSocket(request, new okhttp3.WebSocketListener() {
            @Override
            public void onOpen(okhttp3.WebSocket webSocket, okhttp3.Response response) {
                if (id != generation) return;
                webSocket.send(okio.ByteString.of(streamParams));
                notifyOpen(id);
            }

            @Override
            public void onMessage(okhttp3.WebSocket webSocket, okio.ByteString bytes) {
                if (id == generation) handleBinary(bytes.toByteArray(), id);
            }

            @Override
            public void onClosing(okhttp3.WebSocket webSocket, int code, String reason) {
                webSocket.close(code, reason);
            }

            @Override
            public void onClosed(okhttp3.WebSocket webSocket, int code, String reason) {
                if (socket == webSocket) {
                    socket = null;
                }
                notifyClosed(reason == null ? "closed" : reason, id);
            }

            @Override
            public void onFailure(okhttp3.WebSocket webSocket, Throwable t, okhttp3.Response response) {
                if (socket == webSocket) {
                    socket = null;
                }
                String message = "websocket_failed";
                if (response != null && response.code() == 401) {
                    message = "websocket_unauthorized";
                } else if (t != null && t.getMessage() != null) {
                    message = ServerTls.isTlsFailure(t) ? "TLS certificate verification failed; reconnect in server settings" : t.getMessage();
                }
                notifyFailure(message, id);
            }
        });
    }

    void sendControl(byte[] payload) {
        if (socket == null || payload == null || payload.length == 0) {
            return;
        }
        socket.send(okio.ByteString.of(payload));
    }

    boolean isOpen() {
        return socket != null;
    }

    void close() {
        closeQuietly();
    }

    private void handleBinary(byte[] bytes, long id) {
        if (startsWithMagic(bytes, MAGIC_INITIAL)) {
            notifyStreamReadyOnce(id);
            return;
        }
        if (startsWithMagic(bytes, MAGIC_MESSAGE) || startsWithMagic(bytes, MAGIC_AUDIO)) {
            return;
        }
        decoder.pushFrame(bytes);
    }

    private void notifyStreamReadyOnce(long id) {
        if (!streamReadySent.compareAndSet(false, true)) {
            return;
        }
        mainHandler.post(() -> {
            if (id == generation && listener != null) {
                listener.onStreamReady();
            }
        });
    }

    private static boolean startsWithMagic(byte[] bytes, byte[] magic) {
        if (bytes.length < magic.length) {
            return false;
        }
        for (int index = 0; index < magic.length; index += 1) {
            if (bytes[index] != magic[index]) {
                return false;
            }
        }
        return true;
    }

    private void closeQuietly() {
        ++generation; // A closing socket must not report an error into the next cast.
        if (socket != null) {
            try {
                socket.close(1000, "client_stop");
            } catch (Exception ignored) {
                // ignore
            }
            socket = null;
        }
    }

    private void notifyOpen(long id) {
        mainHandler.post(() -> {
            if (id == generation && listener != null) {
                listener.onOpen();
            }
        });
    }

    private void notifyClosed(String reason, long id) {
        mainHandler.post(() -> {
            if (id == generation && listener != null) {
                listener.onClosed(reason);
            }
        });
    }

    private void notifyFailure(String message, long id) {
        mainHandler.post(() -> {
            if (id == generation && listener != null) {
                listener.onFailure(message);
            }
        });
    }
}

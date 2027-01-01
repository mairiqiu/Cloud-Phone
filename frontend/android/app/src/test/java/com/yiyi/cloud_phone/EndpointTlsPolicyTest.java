package com.yiyi.cloud_phone;

import static org.junit.Assert.*;
import android.content.SharedPreferences;
import java.lang.reflect.Field;
import java.lang.reflect.Proxy;
import java.util.HashMap;
import java.util.Map;
import org.junit.After;
import org.junit.Before;
import java.io.IOException;
import java.net.URL;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.X509TrustManager;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.tls.HandshakeCertificates;
import okhttp3.tls.HeldCertificate;
import org.junit.Test;

public class EndpointTlsPolicyTest {
    private final Map<String, String> pins = new HashMap<>();
    private Field storeField;

    @Before public void installInMemoryPinStore() throws Exception {
        storeField = ServerTls.class.getDeclaredField("preferences");
        storeField.setAccessible(true);
        SharedPreferences prefs = (SharedPreferences) Proxy.newProxyInstance(
                SharedPreferences.class.getClassLoader(), new Class<?>[]{SharedPreferences.class},
                (proxy, method, args) -> {
                    switch (method.getName()) {
                        case "getString": return pins.getOrDefault((String) args[0], (String) args[1]);
                        case "contains": return pins.containsKey((String) args[0]);
                        case "edit": return Proxy.newProxyInstance(
                                SharedPreferences.Editor.class.getClassLoader(),
                                new Class<?>[]{SharedPreferences.Editor.class},
                                (editor, call, values) -> {
                                    switch (call.getName()) {
                                        case "putString": pins.put((String) values[0], (String) values[1]); return editor;
                                        case "remove": pins.remove((String) values[0]); return editor;
                                        case "commit": return true;
                                        default: throw new UnsupportedOperationException(call.getName());
                                    }
                                });
                        default: throw new UnsupportedOperationException(method.getName());
                    }
                });
        storeField.set(null, prefs);
    }

    @After public void clearTestStore() throws Exception { storeField.set(null, null); }

    private HeldCertificate certificate(String name) {
        return new HeldCertificate.Builder().commonName(name).addSubjectAlternativeName(name).build();
    }

    private MockWebServer server(HeldCertificate cert) throws Exception {
        HandshakeCertificates credentials = new HandshakeCertificates.Builder().heldCertificate(cert).build();
        MockWebServer server = new MockWebServer();
        server.useHttps(credentials.sslSocketFactory(), false);
        server.start();
        return server;
    }

    private OkHttpClient client(X509Certificate cert) throws Exception {
        X509TrustManager trust = EndpointTlsPolicy.pinned(cert);
        return new OkHttpClient.Builder()
                .sslSocketFactory(EndpointTlsPolicy.context(trust).getSocketFactory(), trust)
                .followRedirects(false).followSslRedirects(false).build();
    }

    @Test public void exactPinRejectsReplacementAndFingerprintMismatch() throws Exception {
        HeldCertificate first = certificate("localhost");
        HeldCertificate second = certificate("localhost");
        String fp = EndpointTlsPolicy.fingerprint(first.certificate());
        assertEquals(64, fp.length());
        assertTrue(EndpointTlsPolicy.matchesFingerprint(first.certificate(), fp.toUpperCase()));
        assertFalse(EndpointTlsPolicy.matchesFingerprint(first.certificate(), EndpointTlsPolicy.fingerprint(second.certificate())));
        X509TrustManager trust = EndpointTlsPolicy.pinned(first.certificate());
        try {
            trust.checkServerTrusted(new X509Certificate[]{second.certificate()}, "RSA");
            fail("Rotated leaf must fail closed");
        } catch (CertificateException expected) {}
    }

    @Test public void inspectionRejectsHandshakeAndSendsNoHttpRequest() throws Exception {
        HeldCertificate leaf = certificate("localhost");
        try (MockWebServer server = server(leaf)) {
            X509Certificate captured = EndpointTlsPolicy.inspectUntrustedLeaf("localhost", server.getPort());
            assertEquals(EndpointTlsPolicy.fingerprint(leaf.certificate()), EndpointTlsPolicy.fingerprint(captured));
            assertEquals(0, server.getRequestCount());
        }
    }

    @Test public void strictSystemTrustRejectsSelfSignedThenPinnedHttpsAndWssWork() throws Exception {
        HeldCertificate leaf = certificate("localhost");
        try (MockWebServer server = server(leaf)) {
            try (Response ignored = new OkHttpClient().newCall(new Request.Builder().url(server.url("/api/ping")).build()).execute()) {
                fail("Untrusted self-signed server accepted");
            } catch (IOException expected) {}
            // Exercise the same app trust-confirmation and HTTP transport used by login.
            String fp = EndpointTlsPolicy.fingerprint(leaf.certificate());
            try {
                ServerTls.verifyAndTrust("localhost", server.getPort(), leaf.certificate(), "wrong");
                fail("Unexpected pin without independent fingerprint");
            } catch (CertificateException expected) {}
            assertFalse(ServerTls.hasPin("localhost", server.getPort()));
            server.enqueue(new MockResponse().setBody("ok"));
            ServerTls.verifyAndTrust("localhost", server.getPort(), leaf.certificate(), fp);
            assertEquals(fp, ServerTls.savedFingerprint("localhost", server.getPort()));
            assertFalse(ServerTls.hasPin("127.0.0.1", server.getPort()));
            server.enqueue(new MockResponse().setBody("ok"));
            HttpsURLConnection conn = (HttpsURLConnection) ServerTls.openConnection(new URL(server.url("/api/ping").toString()));
            assertEquals(200, conn.getResponseCode());
            conn.disconnect();

            server.enqueue(new MockResponse().withWebSocketUpgrade(new WebSocketListener() {
                @Override public void onOpen(WebSocket ws, Response response) { ws.send("ok"); }
            }));
            CountDownLatch received = new CountDownLatch(1);
            Request request = new Request.Builder().url(server.url("/socket")).build();
            WebSocket ws = ServerTls.webSocketClient(new OkHttpClient(), request).newWebSocket(request,
                    new WebSocketListener() {
                        @Override public void onMessage(WebSocket webSocket, String text) {
                            if ("ok".equals(text)) received.countDown();
                        }
                    });
            assertTrue("Pinned websocket must deliver frames", received.await(5, TimeUnit.SECONDS));
            ws.cancel();
            ServerTls.forget("localhost", server.getPort());
            assertFalse(ServerTls.hasPin("localhost", server.getPort()));
        }
    }

    @Test public void hostnameMismatchAndCertificateRotationFailClosed() throws Exception {
        HeldCertificate wrongHost = certificate("not-localhost.invalid");
        try (MockWebServer server = server(wrongHost)) {
            try {
                ServerTls.verifyAndTrust("localhost", server.getPort(), wrongHost.certificate(),
                        EndpointTlsPolicy.fingerprint(wrongHost.certificate()));
                fail("Verification saved a hostname mismatch");
            } catch (IOException expected) {}
            assertFalse(ServerTls.hasPin("localhost", server.getPort()));
            try (Response ignored = client(wrongHost.certificate()).newCall(
                    new Request.Builder().url(server.url("/api/ping")).build()).execute()) {
                fail("Hostname mismatch accepted");
            } catch (IOException expected) {}
        }
        HeldCertificate oldLeaf = certificate("localhost");
        HeldCertificate changedLeaf = certificate("localhost");
        try (MockWebServer server = server(changedLeaf)) {
            try (Response ignored = client(oldLeaf.certificate()).newCall(
                    new Request.Builder().url(server.url("/api/ping")).build()).execute()) {
                fail("New leaf accepted with old pin");
            } catch (IOException expected) {}
        }
    }

    @Test public void endpointScopePreservesHttpsAndWssWhenAnotherEndpointUsesHttp() {
        ServerUrl.setEndpointScheme("localhost", 8443, "https");
        ServerUrl.setEndpointScheme("localhost", 8080, "http");
        assertEquals("https://localhost:8443/api/ping", ServerUrl.httpUrl("localhost", 8443, "/api/ping"));
        assertEquals("wss://localhost:8443/socket", ServerUrl.wsUrl("localhost", 8443, "/socket"));
        assertEquals("http://localhost:8080/api/ping", ServerUrl.httpUrl("localhost", 8080, "/api/ping"));
        assertNotEquals(ServerTls.endpointKey("localhost", 8443), ServerTls.endpointKey("localhost", 8080));
        assertNotEquals(ServerTls.endpointKey("localhost", 8443), ServerTls.endpointKey("127.0.0.1", 8443));
    }
}

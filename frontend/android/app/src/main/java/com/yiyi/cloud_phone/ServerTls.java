package com.yiyi.cloud_phone;

import android.content.Context;
import android.content.SharedPreferences;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.GeneralSecurityException;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.Base64;
import java.util.Locale;
import java.util.concurrent.TimeUnit;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLException;
import javax.net.ssl.X509TrustManager;
import okhttp3.HttpUrl;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;

/** Shared transport policy for every Cloud-Phone HTTPS and WSS connection. */
public final class ServerTls {
    private static final String STORE = "cloud_phone_endpoint_tls";
    private static volatile SharedPreferences preferences;
    private ServerTls() {}

    public static void initialize(Context context) {
        preferences = context.getApplicationContext().getSharedPreferences(STORE, Context.MODE_PRIVATE);
    }

    private static SharedPreferences prefs() throws IOException {
        SharedPreferences p = preferences;
        if (p == null) throw new IOException("TLS endpoint store not initialized");
        return p;
    }

    static String endpointKey(String host, int port) {
        String canonical = new HttpUrl.Builder().scheme("https").host(host).port(port).build().host();
        return "https://" + canonical.toLowerCase(Locale.ROOT) + ":" + port;
    }

    public static boolean hasPin(String host, int port) throws IOException {
        return prefs().contains(endpointKey(host, port));
    }

    private static X509Certificate load(String host, int port) throws IOException {
        String encoded = prefs().getString(endpointKey(host, port), null);
        if (encoded == null) return null;
        try {
            return EndpointTlsPolicy.decode(Base64.getDecoder().decode(encoded));
        } catch (Exception e) {
            // A corrupt persisted pin is not permission to fall back to normal trust.
            throw new javax.net.ssl.SSLException("Invalid saved TLS certificate", e);
        }
    }

    public static String savedFingerprint(String host, int port) throws IOException {
        X509Certificate cert = load(host, port);
        if (cert == null) return "";
        try {
            return EndpointTlsPolicy.fingerprint(cert);
        } catch (CertificateException e) {
            throw new IOException("Invalid saved TLS certificate", e);
        }
    }

    public static void forget(String host, int port) throws IOException {
        if (!prefs().edit().remove(endpointKey(host, port)).commit()) {
            throw new IOException("Could not remove saved TLS certificate");
        }
    }

    public static HttpURLConnection openConnection(URL url) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) url.openConnection();
        // Never redirect credentials to another endpoint or from HTTPS to HTTP.
        connection.setInstanceFollowRedirects(false);
        if (connection instanceof HttpsURLConnection) {
            int port = url.getPort() == -1 ? 443 : url.getPort();
            X509Certificate cert = load(url.getHost(), port);
            if (cert != null) {
                try {
                    X509TrustManager trust = EndpointTlsPolicy.pinned(cert);
                    ((HttpsURLConnection) connection).setSSLSocketFactory(EndpointTlsPolicy.context(trust).getSocketFactory());
                    // Keep platform hostname verification intact.
                } catch (GeneralSecurityException e) {
                    throw new IOException("Saved TLS certificate rejected", e);
                }
            }
        }
        return connection;
    }

    public static OkHttpClient webSocketClient(OkHttpClient base, Request request) throws IOException {
        return clientForRequest(base, request);
    }

    public static OkHttpClient clientForRequest(OkHttpClient base, Request request) throws IOException {
        HttpUrl url = request.url();
        OkHttpClient.Builder builder = base.newBuilder().followRedirects(false).followSslRedirects(false);
        if (url.isHttps()) {
            X509Certificate cert = load(url.host(), url.port());
            if (cert != null) {
                try {
                    X509TrustManager trust = EndpointTlsPolicy.pinned(cert);
                    builder.sslSocketFactory(EndpointTlsPolicy.context(trust).getSocketFactory(), trust);
                    // Do not override OkHttp's standard hostname verifier.
                } catch (GeneralSecurityException e) {
                    throw new IOException("Saved TLS certificate rejected", e);
                }
            }
        }
        return builder.build();
    }

    public static boolean isTlsFailure(Throwable error) {
        for (Throwable cause = error; cause != null; cause = cause.getCause()) {
            if (cause instanceof SSLException || cause instanceof CertificateException) return true;
        }
        return false;
    }

    static X509Certificate inspect(String host, int port) throws IOException, GeneralSecurityException {
        return EndpointTlsPolicy.inspectUntrustedLeaf(host, port);
    }

    static String fingerprint(X509Certificate certificate) throws CertificateException {
        return EndpointTlsPolicy.fingerprint(certificate);
    }

    static boolean matchesFingerprint(X509Certificate certificate, String entered) throws CertificateException {
        return EndpointTlsPolicy.matchesFingerprint(certificate, entered);
    }

    /** Authenticate the endpoint using only the independently verified exact leaf and
     * the default hostname verifier. No cookies or credentials are attached to this probe.
     * Persist the trust only after a successful HTTPS ping, never on a failed handshake.
     */
    static void verifyAndTrust(String host, int port, X509Certificate certificate, String entered)
            throws GeneralSecurityException, IOException {
        if (!matchesFingerprint(certificate, entered)) throw new CertificateException("Fingerprint does not match");
        X509TrustManager trust = EndpointTlsPolicy.pinned(certificate);
        OkHttpClient probe = new OkHttpClient.Builder()
                .connectTimeout(5, TimeUnit.SECONDS).readTimeout(5, TimeUnit.SECONDS)
                .followRedirects(false).followSslRedirects(false)
                .sslSocketFactory(EndpointTlsPolicy.context(trust).getSocketFactory(), trust)
                .cookieJar(okhttp3.CookieJar.NO_COOKIES).build();
        HttpUrl url = new HttpUrl.Builder().scheme("https").host(host).port(port)
                .addPathSegments("api/ping").build();
        try (Response response = probe.newCall(new Request.Builder().url(url).build()).execute()) {
            if (!response.isSuccessful()) throw new IOException("HTTPS ping failed: " + response.code());
        } finally {
            probe.connectionPool().evictAll();
            probe.dispatcher().executorService().shutdown();
        }
        String encoded = Base64.getEncoder().encodeToString(certificate.getEncoded());
        if (!prefs().edit().putString(endpointKey(url.host(), port), encoded).commit()) {
            throw new IOException("Could not save endpoint TLS certificate");
        }
    }
}

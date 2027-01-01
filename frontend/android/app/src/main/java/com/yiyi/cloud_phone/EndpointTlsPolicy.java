package com.yiyi.cloud_phone;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.cert.CertificateException;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.Locale;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLException;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.X509TrustManager;
import javax.net.ssl.TrustManager;
import javax.net.ssl.TrustManagerFactory;

/** Exact endpoint leaf trust. No global trust override or hostname verifier override. */
final class EndpointTlsPolicy {
    private EndpointTlsPolicy() {}

    static X509Certificate decode(byte[] der) throws CertificateException {
        return (X509Certificate) CertificateFactory.getInstance("X.509")
                .generateCertificate(new ByteArrayInputStream(der));
    }

    static String fingerprint(X509Certificate leaf) throws CertificateException {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(leaf.getEncoded());
            StringBuilder out = new StringBuilder(64);
            for (byte b : digest) out.append(String.format(Locale.ROOT, "%02x", b & 0xff));
            return out.toString();
        } catch (GeneralSecurityException e) {
            throw new CertificateException("Unable to calculate certificate fingerprint", e);
        }
    }

    static String normalizeFingerprint(String raw) {
        String value = raw == null ? "" : raw.replaceAll("[:\\s]", "").toLowerCase(Locale.ROOT);
        return value.matches("[0-9a-f]{64}") ? value : "";
    }

    static boolean matchesFingerprint(X509Certificate leaf, String entered) throws CertificateException {
        return fingerprint(leaf).equals(normalizeFingerprint(entered));
    }

    static void validateSelfSigned(X509Certificate leaf) throws CertificateException {
        leaf.checkValidity();
        if (!leaf.getSubjectX500Principal().equals(leaf.getIssuerX500Principal())) {
            throw new CertificateException("Only a self-signed server certificate can be trusted here");
        }
        try {
            leaf.verify(leaf.getPublicKey());
        } catch (GeneralSecurityException e) {
            throw new CertificateException("Invalid self-signed certificate", e);
        }
    }

    static X509TrustManager pinned(X509Certificate leaf) throws GeneralSecurityException, IOException {
        validateSelfSigned(leaf);
        KeyStore anchors = KeyStore.getInstance(KeyStore.getDefaultType());
        anchors.load(null, null);
        anchors.setCertificateEntry("endpoint-leaf", leaf);
        TrustManagerFactory factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        factory.init(anchors);
        X509TrustManager anchor = null;
        for (TrustManager manager : factory.getTrustManagers()) {
            if (manager instanceof X509TrustManager) anchor = (X509TrustManager) manager;
        }
        if (anchor == null) throw new CertificateException("No X509 trust manager");
        final X509TrustManager delegate = anchor;
        final byte[] expected = leaf.getEncoded();
        return new X509TrustManager() {
            @Override public void checkServerTrusted(X509Certificate[] chain, String authType)
                    throws CertificateException {
                if (chain == null || chain.length == 0
                        || !MessageDigest.isEqual(expected, chain[0].getEncoded())) {
                    throw new CertificateException("Cloud-Phone server certificate changed");
                }
                chain[0].checkValidity();
                delegate.checkServerTrusted(chain, authType);
            }
            @Override public void checkClientTrusted(X509Certificate[] chain, String authType)
                    throws CertificateException {
                throw new CertificateException("Client certificate trust is not supported");
            }
            @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[]{leaf}; }
        };
    }

    static SSLContext context(X509TrustManager trust) throws GeneralSecurityException {
        SSLContext ssl = SSLContext.getInstance("TLS");
        ssl.init(null, new TrustManager[]{trust}, null);
        return ssl;
    }

    /** Retrieve the presented leaf without ever accepting it or sending an HTTP request.
     * This socket always rejects the certificate. Only an independent fingerprint check
     * and subsequent normal, hostname-verified pinned connection can authorize trust.
     */
    static X509Certificate inspectUntrustedLeaf(String host, int port) throws IOException, GeneralSecurityException {
        final X509Certificate[] captured = new X509Certificate[1];
        X509TrustManager reject = new X509TrustManager() {
            @Override public void checkServerTrusted(X509Certificate[] chain, String authType)
                    throws CertificateException {
                if (chain != null && chain.length > 0) captured[0] = chain[0];
                throw new CertificateException("Certificate inspection only; never trust");
            }
            @Override public void checkClientTrusted(X509Certificate[] chain, String authType)
                    throws CertificateException {
                throw new CertificateException("Certificate inspection only; never trust");
            }
            @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
        };
        String socketHost = host.startsWith("[") && host.endsWith("]")
                ? host.substring(1, host.length() - 1) : host;
        try (Socket tcp = new Socket()) {
            tcp.connect(new InetSocketAddress(socketHost, port), 5000);
            try (SSLSocket socket = (SSLSocket) context(reject).getSocketFactory()
                    .createSocket(tcp, socketHost, port, true)) {
                socket.setSoTimeout(5000);
                try {
                    socket.startHandshake();
                    throw new CertificateException("Inspection unexpectedly completed TLS handshake");
                } catch (SSLException e) {
                    if (captured[0] == null) throw e;
                }
            }
        }
        if (captured[0] == null) throw new CertificateException("No server certificate presented");
        validateSelfSigned(captured[0]);
        return captured[0];
    }
}

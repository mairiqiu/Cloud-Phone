package com.yiyi.cloud_phone;

import java.io.IOException;
import java.net.ConnectException;
import java.net.NoRouteToHostException;
import java.net.SocketTimeoutException;
import java.net.URI;
import java.net.UnknownHostException;
import java.security.cert.CertificateException;
import java.util.Locale;
import javax.net.ssl.SSLException;

/** Select a server before login. Never replay an application request at a different origin. */
final class RoutePolicy {
    enum Mode { SINGLE, AUTO, LOCAL, EXTERNAL }
    final Mode mode;
    final URI local, external;

    RoutePolicy(Mode mode, String local, String external) {
        this.mode = mode;
        this.local = origin(local);
        this.external = origin(external);
        if (this.local.equals(this.external)) throw new IllegalArgumentException("两个地址不能相同");
    }

    /** Both dual-profile origins must be HTTPS, including the LAN (untrusted Wi-Fi may reuse its subnet). */
    static URI origin(String raw) {
        try {
            URI u = new URI(raw.trim());
            if (!"https".equalsIgnoreCase(u.getScheme()) || u.getHost() == null || u.getUserInfo() != null
                    || u.getQuery() != null || u.getFragment() != null
                    || !(u.getRawPath().isEmpty() || "/".equals(u.getRawPath()))
                    || u.getPort() == 0 || u.getPort() > 65535 || u.getRawAuthority().endsWith(":"))
                throw new IllegalArgumentException();
            return new URI("https", null, u.getHost().toLowerCase(Locale.ROOT),
                    u.getPort() == -1 ? 443 : u.getPort(), null, null, null);
        } catch (Exception e) {
            throw new IllegalArgumentException("请输入完整 HTTPS 地址，可带端口；不能包含账号、路径或参数", e);
        }
    }

    interface Probe { void check(URI origin) throws IOException; }
    static final class Result {
        final URI origin;
        final IOException failure;
        Result(URI origin, IOException failure) { this.origin = origin; this.failure = failure; }
    }

    Result select(Probe probe) {
        if (mode == Mode.SINGLE) throw new IllegalStateException("Single endpoint is handled separately");
        URI first = mode == Mode.EXTERNAL ? external : local;
        Result r = tryOne(first, probe);
        if (mode == Mode.AUTO && r.failure != null && isUnreachable(r.failure))
            return tryOne(external, probe);
        return r;
    }

    private static Result tryOne(URI u, Probe probe) {
        try { probe.check(u); return new Result(u, null); }
        catch (IOException ex) { return new Result(u, ex); }
    }

    static boolean isUnreachable(Throwable e) {
        boolean transport = false;
        for (int n = 0; e != null && n < 12; n++, e = e.getCause()) {
            if (e instanceof SSLException || e instanceof CertificateException) return false;
            if (e instanceof ConnectException || e instanceof NoRouteToHostException ||
                    e instanceof UnknownHostException || e instanceof SocketTimeoutException ||
                    (e instanceof java.io.InterruptedIOException && "timeout".equals(e.getMessage()))) transport = true;
        }
        return transport;
    }
}

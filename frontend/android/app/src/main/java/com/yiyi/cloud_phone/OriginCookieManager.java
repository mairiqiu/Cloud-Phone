package com.yiyi.cloud_phone;

import java.io.IOException;
import java.net.CookieManager;
import java.net.URI;
import java.util.Collections;
import java.util.List;
import java.util.Map;

/** A java.net cookie jar normally permits other ports and some sibling domains. Never do that
 * for phone-control sessions: this in-memory manager is bound to one complete origin. */
final class OriginCookieManager extends CookieManager {
    private final URI origin;
    OriginCookieManager(URI origin) { this.origin = origin; }

    boolean matches(URI u) {
        return u != null && origin != null && u.getHost() != null && u.getUserInfo() == null &&
                origin.getHost().equalsIgnoreCase(u.getHost()) && origin.getScheme().equalsIgnoreCase(u.getScheme()) &&
                port(origin) == port(u);
    }

    private static int port(URI u) {
        return u.getPort() >= 0 ? u.getPort() : ("https".equalsIgnoreCase(u.getScheme()) ? 443 : 80);
    }

    @Override public Map<String, List<String>> get(URI u, Map<String, List<String>> headers) throws IOException {
        return matches(u) ? super.get(u, headers) : Collections.emptyMap();
    }

    @Override public void put(URI u, Map<String, List<String>> headers) throws IOException {
        if (matches(u)) super.put(u, headers);
    }
}

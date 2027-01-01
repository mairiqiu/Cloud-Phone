package com.yiyi.cloud_phone;

import org.junit.Test;
import java.io.IOException;
import java.net.*;
import java.util.*;
import javax.net.ssl.SSLHandshakeException;
import static org.junit.Assert.*;

public class RoutePolicyTest {
    private static final String LAN = "https://lan.example:8443";
    private static final String WAN = "https://phone.example";
    private static RoutePolicy policy(RoutePolicy.Mode mode) { return new RoutePolicy(mode, LAN, WAN); }

    @Test public void localFirstAndManualModesNeverProbeTheOtherOrigin() {
        for (RoutePolicy.Mode mode : new RoutePolicy.Mode[]{RoutePolicy.Mode.AUTO, RoutePolicy.Mode.LOCAL, RoutePolicy.Mode.EXTERNAL}) {
            RoutePolicy p = policy(mode);
            List<URI> seen = new ArrayList<>();
            assertNull(p.select(seen::add).failure);
            assertEquals(Collections.singletonList(mode == RoutePolicy.Mode.EXTERNAL ? p.external : p.local), seen);
            if (mode != RoutePolicy.Mode.AUTO) {
                seen.clear();
                assertNotNull(p.select(u -> { seen.add(u); throw new ConnectException("refused"); }).failure);
                assertEquals(1, seen.size());
            }
        }
    }

    @Test public void failoverOnlyForNetworkFailureNotCertificateRejectionHttpOrInvalidPayload() {
        RoutePolicy p = policy(RoutePolicy.Mode.AUTO);
        for (IOException e : new IOException[]{new ConnectException(), new NoRouteToHostException(),
                new UnknownHostException(), new SocketTimeoutException()}) {
            List<URI> seen = new ArrayList<>();
            RoutePolicy.Result r = p.select(u -> { seen.add(u); if (u.equals(p.local)) throw e; });
            assertNull(r.failure); assertEquals(Arrays.asList(p.local, p.external), seen);
        }
        SSLHandshakeException tls = new SSLHandshakeException("certificate invalid");
        tls.initCause(new SocketTimeoutException("handshake"));
        for (IOException e : new IOException[]{tls, new IOException("wrapped", tls),
                new IOException("HTTP 401"), new IOException("HTTP 502"), new IOException("wrong service")}) {
            List<URI> seen = new ArrayList<>();
            RoutePolicy.Result r = p.select(u -> { seen.add(u); throw e; });
            assertSame(e, r.failure); assertEquals(Collections.singletonList(p.local), seen);
        }
    }

    @Test public void externalFailureReportsExternalAndDoesNotLoop() {
        RoutePolicy p = policy(RoutePolicy.Mode.AUTO);
        List<URI> seen = new ArrayList<>();
        RoutePolicy.Result r = p.select(u -> { seen.add(u); throw new ConnectException(); });
        assertEquals(p.external, r.origin); assertNotNull(r.failure); assertEquals(2, seen.size());
    }

    @Test public void onlyExplicitHttpsOriginsAreAccepted() {
        assertEquals("https://phone.example:443", RoutePolicy.origin("HTTPS://PHONE.example/").toString());
        assertEquals("https://[::1]:8443", RoutePolicy.origin("https://[::1]:8443").toString());
        for (String raw : new String[]{"phone.example", "http://phone.example", "https://a@phone.example",
                "https://phone.example:0", "https://phone.example:99999", "https://phone.example:",
                "https://phone.example/path","https://phone.example?token=x","https://phone.example#frag"}) {
            assertThrows(IllegalArgumentException.class, () -> RoutePolicy.origin(raw));
        }
        assertThrows(IllegalArgumentException.class, () -> new RoutePolicy(RoutePolicy.Mode.AUTO, WAN, WAN + ":443"));
    }

    @Test public void cookieJarFiltersSubdomainsProtocolsAndPortsAndRetainsOnlyApprovedSetCookies() throws Exception {
        URI a = URI.create("https://phone.example:8443"), b = URI.create("https://phone.example:443");
        OriginCookieManager jar = new OriginCookieManager(a);
        Map<String, List<String>> set = Collections.singletonMap("Set-Cookie",
                Collections.singletonList("sid=aaa; Domain=phone.example; Secure; Path=/"));
        jar.put(a, set);
        assertTrue(jar.get(a, Collections.emptyMap()).toString().contains("aaa"));
        assertTrue(jar.get(b, Collections.emptyMap()).isEmpty());
        assertTrue(jar.get(URI.create("http://phone.example:8443"), Collections.emptyMap()).isEmpty());
        assertTrue(jar.get(URI.create("https://sub.phone.example:8443"), Collections.emptyMap()).isEmpty());
        jar.put(b, Collections.singletonMap("Set-Cookie", Collections.singletonList("sid=bbb; Path=/")));
        assertFalse(jar.get(a, Collections.emptyMap()).toString().contains("bbb"));
    }
}

package com.yiyi.cloud_phone;

import java.io.IOException;
import java.net.CookieHandler;
import java.net.URI;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import okhttp3.Request;

/** Read cookie headers through the origin policy, never directly from a shared raw cookie store. */
public final class SessionCookieHelper {
    private SessionCookieHelper() {}
    public static void attach(Request.Builder builder, String host, int port) {
        CookieHandler handler = CookieHandler.getDefault();
        if (!(handler instanceof OriginCookieManager)) return;
        URI uri = URI.create(ServerUrl.httpBase(host, port) + "/");
        try {
            Map<String, List<String>> headers = handler.get(uri, Collections.emptyMap());
            for (Map.Entry<String,List<String>> entry : headers.entrySet()) {
                if ("Cookie".equalsIgnoreCase(entry.getKey()) && !entry.getValue().isEmpty())
                    builder.header("Cookie", String.join("; ", entry.getValue()));
            }
        } catch (IOException e) {
            android.util.Log.w("CloudPhone", "Session cookie not available for this endpoint");
        }
    }
}

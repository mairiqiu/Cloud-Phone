package com.yiyi.cloud_phone;

import org.json.JSONObject;
import java.io.IOException;
import java.net.URI;
import java.util.concurrent.TimeUnit;
import okhttp3.CookieJar;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;

/** No session cookies, credentials, redirects or mutating requests during endpoint selection. */
final class RouteProbe {
    private static final long MAX_BODY = 8192;
    private static final OkHttpClient BASE = new OkHttpClient.Builder()
            .cookieJar(CookieJar.NO_COOKIES).followRedirects(false).followSslRedirects(false)
            .retryOnConnectionFailure(false)
            .connectTimeout(1800, TimeUnit.MILLISECONDS).readTimeout(2500, TimeUnit.MILLISECONDS)
            .callTimeout(4, TimeUnit.SECONDS).build();
    private RouteProbe() {}
    static void check(URI origin) throws IOException {
        Request request = new Request.Builder().url(origin.resolve("/api/ping").toString()).get().build();
        try (Response r = ServerTls.clientForRequest(BASE, request).newCall(request).execute()) {
            if (r.code() != 200) throw new IOException("HTTP " + r.code() + "；请检查反向代理和访问策略");
            String body = r.peekBody(MAX_BODY + 1).string();
            if (body.length() > MAX_BODY) throw new IOException("健康检查响应过大");
            try {
                JSONObject value = new JSONObject(body);
                if (value.optBoolean("encrypted"))
                    value = ApiCrypto.decryptPayload(value,
                            ApiCrypto.derivePasswordEnvelopeKey("cloud-phone", "login-request-wire-v1"));
                if (!value.optBoolean("success") || !"cloud-phone-node".equals(value.optString("service")))
                    throw new IOException("服务不是 Cloud-Phone");
            } catch (IOException e) { throw e; }
            catch (Exception e) { throw new IOException("无法识别 Cloud-Phone 响应，请检查服务器地址", e); }
        }
    }
}

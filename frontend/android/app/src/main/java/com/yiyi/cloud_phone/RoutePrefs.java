package com.yiyi.cloud_phone;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.ConnectivityManager;
import android.net.Network;
import java.net.CookieHandler;
import java.net.URI;
import java.util.Locale;

/** The legacy keys continue to represent only the active endpoint consumed by all device activities. */
final class RoutePrefs {
    private static final String FILE = "cloud_phone_settings";
    private static final String MODE = "routing_mode", LOCAL = "routing_lan", EXTERNAL = "routing_external";
    private static volatile long evaluatedNetwork = Long.MIN_VALUE;
    static SharedPreferences prefs(Context c) { return c.getSharedPreferences(FILE, Context.MODE_PRIVATE); }

    static RoutePolicy.Mode mode(Context c) {
        String m = prefs(c).getString(MODE, RoutePolicy.Mode.SINGLE.name());
        try { return RoutePolicy.Mode.valueOf(m); }
        catch (IllegalArgumentException e) { return RoutePolicy.Mode.SINGLE; }
    }

    static String local(Context c) { return prefs(c).getString(LOCAL, ""); }
    static String external(Context c) { return prefs(c).getString(EXTERNAL, ""); }

    static RoutePolicy read(Context c) { return new RoutePolicy(mode(c), local(c), external(c)); }

    static void save(Context c, RoutePolicy.Mode m, String local, String external) {
        SharedPreferences settings = prefs(c);
        SharedPreferences.Editor editor = settings.edit().putString(MODE, m.name());
        if (m == RoutePolicy.Mode.SINGLE) {
            if (mode(c) != RoutePolicy.Mode.SINGLE) {
                editor.putString("server_host", settings.getString("single_route_host", ""))
                        .putString("server_scheme", settings.getString("single_route_scheme", "http"))
                        .putInt("server_port", settings.getInt("single_route_port", LanServerDefaults.DEFAULT_PORT));
            }
            editor.apply();
            bindCookies(c);
            return;
        }
        RoutePolicy p = new RoutePolicy(m, local, external);
        if (mode(c) == RoutePolicy.Mode.SINGLE) {
            editor.putString("single_route_host", settings.getString("server_host", ""))
                    .putString("single_route_scheme", settings.getString("server_scheme", "http"))
                    .putInt("single_route_port", settings.getInt("server_port", LanServerDefaults.DEFAULT_PORT));
        }
        editor.putString(LOCAL, p.local.toString()).putString(EXTERNAL, p.external.toString()).apply();
    }

    static String active(Context c) {
        SharedPreferences p = prefs(c);
        String h = p.getString("server_host", "");
        if (h == null || h.isEmpty()) return "";
        try {
            return new URI(p.getString("server_scheme", "http"), null, h.toLowerCase(Locale.ROOT),
                    p.getInt("server_port", 3000), null, null, null).toString();
        } catch (Exception e) { return ""; }
    }

    static void activate(Context c, URI u) {
        prefs(c).edit().putString("server_host", u.getHost()).putInt("server_port", u.getPort())
                .putString("server_scheme", u.getScheme()).apply();
        ServerUrl.setEndpointScheme(u.getHost(), u.getPort(), u.getScheme());
        bindCookies(c);
    }

    static synchronized void bindCookies(Context c) {
        String origin = active(c);
        URI u = origin.isEmpty() ? null : URI.create(origin);
        CookieHandler old = CookieHandler.getDefault();
        if (!(old instanceof OriginCookieManager) || !((OriginCookieManager) old).matches(u)) {
            CookieHandler.setDefault(new OriginCookieManager(u));
        }
    }

    static long network(Context c) {
        ConnectivityManager cm = c.getSystemService(ConnectivityManager.class);
        Network n = cm == null ? null : cm.getActiveNetwork();
        return n == null ? -1 : n.getNetworkHandle();
    }

    static void checked(long network) { evaluatedNetwork = network; }
    static boolean needsCheck(Context c) {
        return mode(c) == RoutePolicy.Mode.AUTO && evaluatedNetwork != network(c);
    }

    static void clearConfiguredLogins(Context c) {
        // A logout must not silently sign back in through the other saved route.
        for (String raw : new String[]{local(c), external(c)}) {
            if (raw.isEmpty()) continue;
            try {
                String origin = RoutePolicy.origin(raw).toString();
                SessionKeyStore.clearAt(c, origin);
                SavedPasswordStore.clearAt(c, origin);
            } catch (IllegalArgumentException e) { android.util.Log.w("CloudPhone", "Invalid saved route skipped during logout"); }
        }
    }

    static String modeLabel(Context c) {
        switch (mode(c)) {
            case AUTO: return "自动";
            case EXTERNAL: return "仅外网";
            case LOCAL: return "仅内网";
            default: return "单地址";
        }
    }
    static String activeLabel(Context c) {
        String active = active(c);
        if (mode(c) == RoutePolicy.Mode.SINGLE) return active;
        String kind = active.equals(external(c)) ? "外网" : "内网";
        return kind + " · " + active;
    }
}

package com.yiyi.cloud_phone;

import android.content.Context;
import android.content.SharedPreferences;

import androidx.security.crypto.EncryptedSharedPreferences;
import androidx.security.crypto.MasterKey;

final class SessionKeyStore {
    private static final String PREF_FILE = "cloud_phone_secure_prefs";
    private static final String KEY_SESSION = "api_session_encryption_key";

    private SessionKeyStore() {
    }

    // The unscoped v1.30.0 key is deliberately never used at another origin.
    static void save(Context context, String host, int port, String key) {
        String slot = KEY_SESSION + ":" + ServerUrl.httpBase(host, port).toLowerCase(java.util.Locale.ROOT);
        try {
            SharedPreferences.Editor editor = prefs(context).edit().remove(KEY_SESSION);
            if (key == null || key.isEmpty()) editor.remove(slot); else editor.putString(slot, key);
            editor.apply();
        } catch (Exception error) { android.util.Log.w("CloudPhone", "Unable to save endpoint session key"); }
    }

    static String load(Context context) { return readAt(context, RoutePrefs.active(context)); }
    static String load(Context context, String host, int port) {
        return readAt(context, ServerUrl.httpBase(host, port).toLowerCase(java.util.Locale.ROOT));
    }
    private static String readAt(Context context, String origin) {
        try { return prefs(context).getString(KEY_SESSION + ":" + origin, ""); }
        catch (Exception error) { return ""; }
    }

    static void clear(Context context) { clearAt(context, RoutePrefs.active(context)); }
    static void clear(Context context, String host, int port) {
        clearAt(context, ServerUrl.httpBase(host, port).toLowerCase(java.util.Locale.ROOT));
    }
    static void clearAt(Context context, String origin) {
        try { prefs(context).edit().remove(KEY_SESSION).remove(KEY_SESSION + ":" + origin).apply(); }
        catch (Exception error) { android.util.Log.w("CloudPhone", "Unable to clear endpoint session key"); }
    }

    private static SharedPreferences prefs(Context context) throws Exception {
        MasterKey masterKey = new MasterKey.Builder(context)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build();
        return EncryptedSharedPreferences.create(
                context,
                PREF_FILE,
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
        );
    }
}

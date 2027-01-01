package com.yiyi.cloud_phone;

import android.content.Context;
import android.content.SharedPreferences;

import androidx.security.crypto.EncryptedSharedPreferences;
import androidx.security.crypto.MasterKey;

final class SavedPasswordStore {
    private static final String PREF_FILE = "cloud_phone_secure_prefs";
    private static final String KEY_PREFIX = "saved_password_";

    private SavedPasswordStore() {
    }

    static String serverKey(String host, int port) {
        return ServerUrl.httpBase(host.trim().toLowerCase(java.util.Locale.ROOT), port);
    }

    static void save(Context context, String host, int port, String password) {
        if (password == null || password.isEmpty()) {
            return;
        }
        try {
            prefs(context).edit().putString(KEY_PREFIX + serverKey(host, port), password).apply();
        } catch (Exception error) {
            // Ignore secure storage failures; user can sign in manually.
        }
    }

    static String load(Context context, String host, int port) {
        try {
            SharedPreferences store = prefs(context);
            // An old host:port entry has no scheme. Do not migrate it to HTTPS or HTTP.
            String legacy = KEY_PREFIX + host.trim().toLowerCase(java.util.Locale.ROOT) + ":" + port;
            if (store.contains(legacy)) store.edit().remove(legacy).apply();
            return store.getString(KEY_PREFIX + serverKey(host, port), "");
        } catch (Exception error) {
            return "";
        }
    }

    static void clear(Context context, String host, int port) { clearAt(context, serverKey(host, port)); }
    static void clearAt(Context context, String origin) {
        try {
            prefs(context).edit().remove(KEY_PREFIX + origin).apply();
        } catch (Exception error) {
            // Ignore.
        }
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

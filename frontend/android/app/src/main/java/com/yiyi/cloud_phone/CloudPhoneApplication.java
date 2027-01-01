package com.yiyi.cloud_phone;

import android.app.Application;

import com.yiyi.cloud_phone.settings.AppLocaleStore;
import com.yiyi.cloud_phone.settings.AppThemeStore;

/** Community Material font is auto-registered via Jetpack Startup (Iconics typeface library). */
public class CloudPhoneApplication extends Application {
    @Override
    public void onCreate() {
        super.onCreate();
        ServerTls.initialize(this);
        android.content.SharedPreferences prefs = getSharedPreferences(
                com.yiyi.cloud_phone.settings.AppPrefs.NAME, MODE_PRIVATE);
        ServerUrl.setEndpointScheme(prefs.getString("server_host", LanServerDefaults.defaultHost()),
                prefs.getInt("server_port", LanServerDefaults.DEFAULT_PORT),
                prefs.getString("server_scheme", ServerUrl.SCHEME_HTTP));
        RoutePrefs.bindCookies(this);
        AppThemeStore.applySaved(this);
        AppLocaleStore.applySaved(this);
    }
}

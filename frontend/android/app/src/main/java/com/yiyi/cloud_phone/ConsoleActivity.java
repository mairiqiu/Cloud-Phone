package com.yiyi.cloud_phone;

import android.content.Intent;
import android.os.Bundle;

import androidx.activity.EdgeToEdge;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.fragment.app.Fragment;

import com.google.android.material.navigation.NavigationBarView;
import com.yiyi.cloud_phone.group.GroupControlFragment;
import com.yiyi.cloud_phone.logs.LogsFragment;

public class ConsoleActivity extends AppCompatActivity {
    private static final String KEY_SELECTED_NAV = "selected_nav";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (SessionKeyStore.load(this).isEmpty()) {
            startActivity(new Intent(this, MainActivity.class));
            finish();
            return;
        }
        EdgeToEdge.enable(this);
        setContentView(R.layout.activity_console);
        com.yiyi.cloud_phone.logs.AppEventLogger.get().attach(this);

        ViewCompat.setOnApplyWindowInsetsListener(findViewById(R.id.consoleRoot), (view, insets) -> {
            Insets systemBars = insets.getInsets(WindowInsetsCompat.Type.systemBars());
            view.setPadding(systemBars.left, systemBars.top, systemBars.right, 0);
            return insets;
        });

        NavigationBarView bottomNav = findViewById(R.id.bottomNav);
        bottomNav.getMenu().findItem(R.id.nav_devices).setIcon(AppIcons.tabDevices(this));
        bottomNav.getMenu().findItem(R.id.nav_group).setIcon(AppIcons.tabGroup(this));
        bottomNav.getMenu().findItem(R.id.nav_logs).setIcon(AppIcons.tabLogs(this));
        bottomNav.getMenu().findItem(R.id.nav_settings).setIcon(AppIcons.tabSettings(this));

        ViewCompat.setOnApplyWindowInsetsListener(bottomNav, (view, insets) -> {
            Insets navBars = insets.getInsets(WindowInsetsCompat.Type.systemBars());
            view.setPadding(view.getPaddingLeft(), view.getPaddingTop(), view.getPaddingRight(), navBars.bottom);
            return insets;
        });

        bottomNav.setOnItemSelectedListener(item -> {
            showTab(item.getItemId());
            return true;
        });

        if (savedInstanceState == null) {
            bottomNav.setSelectedItemId(R.id.nav_devices);
        } else {
            bottomNav.setSelectedItemId(
                    savedInstanceState.getInt(KEY_SELECTED_NAV, R.id.nav_devices)
            );
        }
    }

    // Switch only from the idle device-list entry point. Never replay a touch, terminal
    // command, upload or cast against a second endpoint while an operation is active.
    private boolean resumed;
    private boolean routing;
    private int selectedTab;
    private android.net.ConnectivityManager.NetworkCallback networkCallback;
    private final android.os.Handler routeHandler = new android.os.Handler(android.os.Looper.getMainLooper());
    private final Runnable checkRoute = () -> {
        if (!resumed || routing || selectedTab != R.id.nav_devices || isFinishing() || isDestroyed()
                || !RoutePrefs.needsCheck(this) || RoutePrefs.network(this) == -1) return;
        routing = true;
        Intent intent = new Intent(this, MainActivity.class);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
        startActivity(intent);
    };

    @Override protected void onResume() {
        super.onResume();
        resumed = true;
        if (RoutePrefs.mode(this) != RoutePolicy.Mode.AUTO || isFinishing()) return;
        android.net.ConnectivityManager cm = getSystemService(android.net.ConnectivityManager.class);
        if (cm == null) return;
        networkCallback = new android.net.ConnectivityManager.NetworkCallback() {
            @Override public void onAvailable(android.net.Network network) { scheduleRouteCheck(); }
        };
        cm.registerDefaultNetworkCallback(networkCallback, routeHandler);
        scheduleRouteCheck();
    }

    private void scheduleRouteCheck() {
        routeHandler.removeCallbacks(checkRoute);
        routeHandler.postDelayed(checkRoute, 650L);
    }

    @Override protected void onPause() {
        resumed = false;
        routeHandler.removeCallbacks(checkRoute);
        android.net.ConnectivityManager cm = getSystemService(android.net.ConnectivityManager.class);
        if (networkCallback != null && cm != null) cm.unregisterNetworkCallback(networkCallback);
        networkCallback = null;
        super.onPause();
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        NavigationBarView bottomNav = findViewById(R.id.bottomNav);
        outState.putInt(KEY_SELECTED_NAV, bottomNav.getSelectedItemId());
    }

    private void showTab(int itemId) {
        selectedTab = itemId;
        if (resumed && RoutePrefs.mode(this) == RoutePolicy.Mode.AUTO) scheduleRouteCheck();
        Fragment fragment;
        if (itemId == R.id.nav_settings) {
            fragment = new SettingsFragment();
        } else if (itemId == R.id.nav_group) {
            fragment = new GroupControlFragment();
        } else if (itemId == R.id.nav_logs) {
            fragment = new LogsFragment();
        } else {
            fragment = new DevicesFragment();
        }
        getSupportFragmentManager()
                .beginTransaction()
                .replace(R.id.fragmentContainer, fragment)
                .commit();
    }
}

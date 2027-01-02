package com.yiyi.cloud_phone;

import android.app.Activity;
import android.content.pm.ActivityInfo;
import android.content.res.Configuration;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.os.SystemClock;
import android.view.TextureView;
import android.view.View;
import android.widget.TextView;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import com.yiyi.cloud_phone.cast.CastFullscreenActivity;
import com.yiyi.cloud_phone.cast.CastPayloadBuilder;
import java.io.InputStream;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.Base64;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import com.yiyi.cloud_phone.workspace.CastSettingsStore;
import org.junit.Test;
import org.junit.runner.RunWith;
import static org.junit.Assert.*;
import static org.junit.Assume.assumeTrue;

/** Exercise the actual TextureView, OkHttp WSS and MediaCodec, not just a placeholder. */
@RunWith(AndroidJUnit4.class)
public class MirrorSurfaceTest {
    @Test public void startsBackendAndRendersMirror() throws Exception { exercise(false); }
    @Test public void handedOffBackendRendersMirror() throws Exception { exercise(true); }

    @Test public void blueBrandAcrossConsoleAndMirrorWorkspace() throws Exception {
        assumeTrue("Dedicated emulator fixture required",
                "yes".equals(InstrumentationRegistry.getArguments().getString("mirrorFixture")));
        android.app.Instrumentation inst = InstrumentationRegistry.getInstrumentation();
        Context app = inst.getTargetContext();
        String host = "10.0.2.2";
        int port = 19444;
        String previous = com.yiyi.cloud_phone.settings.AppThemeStore.load(app);
        try (InputStream in = inst.getContext().getAssets().open("mirror-test-cert.pem")) {
            X509Certificate cert = (X509Certificate)CertificateFactory.getInstance("X.509").generateCertificate(in);
            ServerTls.verifyAndTrust(host, port, cert, ServerTls.fingerprint(cert));
        }
        try {
            RoutePrefs.save(app, RoutePolicy.Mode.SINGLE, "", "");
            RoutePrefs.activate(app, java.net.URI.create("https://" + host + ":" + port));
            byte[] testKey = new byte[32]; new java.security.SecureRandom().nextBytes(testKey);
            SessionKeyStore.save(app,host,port,Base64.getEncoder().encodeToString(testKey));
            for (String theme : new String[]{"light", "dark"}) {
                inst.runOnMainSync(() -> com.yiyi.cloud_phone.settings.AppThemeStore.save(app, theme));
                try (ActivityScenario<ConsoleActivity> screen = ActivityScenario.launch(ConsoleActivity.class)) {
                    // Test-only session and local TLS fixture. No real accounts/devices are used.
                    int[] tabs = {R.id.nav_devices, R.id.nav_group, R.id.nav_logs, R.id.nav_settings};
                    int[] controls = {R.id.recyclerDevices, R.id.buttonAddGroupDevice, R.id.editLogSearch, R.id.toggleTheme};
                    String[] names = {"devices", "group", "logs", "settings"};
                    for (int index=0; index<tabs.length; index++) {
                        final int tab=tabs[index], control=controls[index];
                        screen.onActivity(a -> {
                            BrandThemeAssertions.check(a,theme);
                            com.google.android.material.navigation.NavigationBarView nav=a.findViewById(R.id.bottomNav);
                            nav.setSelectedItemId(tab);
                            assertEquals(BrandThemeAssertions.primary(theme), nav.getItemTextColor().getColorForState(
                                    new int[]{android.R.attr.state_checked}, 0));
                        });
                        AtomicBoolean visible=new AtomicBoolean();
                        long until=SystemClock.elapsedRealtime()+12000;
                        while (!visible.get() && SystemClock.elapsedRealtime()<until) {
                            screen.onActivity(a -> {
                                View page=a.findViewById(control);
                                if (page==null) return;
                                if (tab==R.id.nav_devices) {
                                    TextView badge=a.findViewById(R.id.textStatusBadge);
                                    if (badge==null || !badge.isShown()) return;
                                    assertEquals(a.getColor(R.color.status_online_text),badge.getCurrentTextColor());
                                }
                                visible.set(true);
                            });
                            SystemClock.sleep(100);
                        }
                        assertTrue(names[index]+" page visible",visible.get());
                        BrandThemeAssertions.capture(names[index],theme);
                    }
                }
                Intent workspace = new Intent(app, DeviceWorkspaceActivity.class)
                        .putExtra(DeviceWorkspaceActivity.EXTRA_SERIAL,"mirror-fixture")
                        .putExtra(DeviceWorkspaceActivity.EXTRA_DISPLAY_NAME,"Test pattern")
                        .putExtra(DeviceWorkspaceActivity.EXTRA_CONNECTED,true)
                        .putExtra(DeviceWorkspaceActivity.EXTRA_SDK,30)
                        .putExtra(DeviceWorkspaceActivity.EXTRA_PLATFORM,"android")
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                try (ActivityScenario<DeviceWorkspaceActivity> screen=ActivityScenario.launch(workspace)) {
                    screen.onActivity(a -> {
                        BrandThemeAssertions.check(a,theme);
                        assertTrue(a.findViewById(R.id.buttonStartCast).isShown());
                        TextView placeholder=a.findViewById(R.id.castViewportPlaceholder);
                        assertEquals(a.getColor(R.color.cast_chrome_text_muted),placeholder.getCurrentTextColor());
                    });
                    BrandThemeAssertions.capture("cast",theme);
                    screen.onActivity(a -> assertTrue(a.findViewById(R.id.buttonStartCast).performClick()));
                    assertLimeFrame(screen, app);
                    BrandThemeAssertions.capture("cast-live",theme);
                    screen.onActivity(a -> a.onBackPressed());
                }
            }
        } finally {
            SessionKeyStore.clear(app,host,port);
            ServerTls.forget(host,port);
            inst.runOnMainSync(() -> com.yiyi.cloud_phone.settings.AppThemeStore.save(app, previous));
        }
    }

    private void exercise(boolean handoff) throws Exception {
        assumeTrue("Dedicated emulator fixture required",
                "yes".equals(InstrumentationRegistry.getArguments().getString("mirrorFixture")));
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();
        String host = "10.0.2.2";
        int port = 19444;
        app.getSharedPreferences("cloud_phone_settings", Context.MODE_PRIVATE).edit()
                .putString("server_host", host).putInt("server_port", port).commit();
        ServerUrl.setEndpointScheme(host, port, "https");
        Context instrumentation = InstrumentationRegistry.getInstrumentation().getContext();
        try (InputStream in = instrumentation.getAssets().open("mirror-test-cert.pem")) {
            X509Certificate cert = (X509Certificate)CertificateFactory.getInstance("X.509").generateCertificate(in);
            ServerTls.verifyAndTrust(host, port, cert, ServerTls.fingerprint(cert));
        }
        byte[] testKey = new byte[32];
        new java.security.SecureRandom().nextBytes(testKey);
        SessionKeyStore.save(app,host,port,Base64.getEncoder().encodeToString(testKey));
        Intent intent = new Intent(app,CastFullscreenActivity.class)
                .putExtra(CastFullscreenActivity.EXTRA_SERIAL,"mirror-fixture")
                .putExtra(CastFullscreenActivity.EXTRA_SDK,30)
                .putExtra(CastFullscreenActivity.EXTRA_CAST_MODE,"MIRROR")
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        if (handoff) {
            intent.putExtra(CastFullscreenActivity.EXTRA_BACKEND_READY,true);
            intent.putExtra(CastFullscreenActivity.EXTRA_STREAM_PARAMS,
                CastPayloadBuilder.streamParamsFromPayload(CastPayloadBuilder.fromMirror(
                        CastSettingsStore.loadMirror(app,"mirror-fixture"),30)));
        }
        try {
            if (handoff) {
                try (ActivityScenario<CastFullscreenActivity> screen = ActivityScenario.launch(intent)) {
                    assertLimeFrame(screen,app);
                    screen.onActivity(a -> a.onBackPressed());
                }
            } else {
                Intent workspace = new Intent(app, DeviceWorkspaceActivity.class)
                        .putExtra(DeviceWorkspaceActivity.EXTRA_SERIAL,"mirror-fixture")
                        .putExtra(DeviceWorkspaceActivity.EXTRA_DISPLAY_NAME,"Test pattern")
                        .putExtra(DeviceWorkspaceActivity.EXTRA_CONNECTED,true)
                        .putExtra(DeviceWorkspaceActivity.EXTRA_SDK,30)
                        .putExtra(DeviceWorkspaceActivity.EXTRA_PLATFORM,"android")
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                try (ActivityScenario<DeviceWorkspaceActivity> screen=ActivityScenario.launch(workspace)) {
                    screen.onActivity(a -> assertTrue(a.findViewById(R.id.buttonStartCast).performClick()));
                    assertLimeFrame(screen,app);
                    screen.onActivity(a -> a.setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE));
                    AtomicBoolean landscape = new AtomicBoolean();
                    long limit=SystemClock.elapsedRealtime()+10000;
                    while (!landscape.get() && SystemClock.elapsedRealtime()<limit) {
                        screen.onActivity(a -> landscape.set(a.getResources().getConfiguration().orientation ==
                                Configuration.ORIENTATION_LANDSCAPE));
                        SystemClock.sleep(100);
                    }
                    assertTrue("Device viewport rotated",landscape.get());
                    assertLimeFrame(screen,app);
                    screen.onActivity(a -> {
                        a.onBackPressed(); // Back stops an active workspace cast; the page stays open.
                        assertFalse(a.isFinishing());
                        assertEquals(a.getString(R.string.workspace_start_cast),
                                ((TextView)a.findViewById(R.id.buttonStartCast)).getText().toString());
                        assertTrue(a.findViewById(R.id.buttonStartCast).performClick());
                    });
                    assertLimeFrame(screen,app);
                    screen.onActivity(a -> a.onBackPressed());
                }
            }
        } finally {
            SessionKeyStore.clear(app,host,port);
            ServerTls.forget(host,port);
        }
    }

    private <T extends Activity> void assertLimeFrame(ActivityScenario<T> screen, Context app) {
            AtomicBoolean green = new AtomicBoolean();
            AtomicReference<String> phase = new AtomicReference<>("");
            long deadline=SystemClock.elapsedRealtime()+20000;
            while (!green.get() && SystemClock.elapsedRealtime()<deadline) {
                screen.onActivity(a -> {
                    TextView log=a.findViewById(R.id.castLogText);
                    phase.set(log.getText().toString());
                    TextureView texture=a.findViewById(R.id.castTexture);
                    View overlay=a.findViewById(R.id.castCanvasLogOverlay);
                    if (!texture.isAvailable() || overlay.getVisibility()!=View.GONE) return;
                    Bitmap bmp=texture.getBitmap(8,8);
                    if (bmp==null) return;
                    int rgb=bmp.getPixel(4,4);
                    bmp.recycle();
                    green.set(Color.green(rgb)>145 && Color.red(rgb)<100 && Color.blue(rgb)<100);
                });
                if (!green.get()) SystemClock.sleep(100);
            }
            assertTrue("Timed out before real lime frame. Startup log:\n"+phase.get(),green.get());
            String startup=phase.get();
            assertTrue("WSS must have opened", startup.contains(app.getString(R.string.cast_log_ws_open)));
            assertTrue("Server init must arrive", startup.contains(app.getString(R.string.cast_log_initial_info)));
    }
}

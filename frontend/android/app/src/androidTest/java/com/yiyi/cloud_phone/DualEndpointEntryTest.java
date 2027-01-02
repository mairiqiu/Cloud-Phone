package com.yiyi.cloud_phone;

import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.view.View;
import android.app.Instrumentation;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.os.ParcelFileDescriptor;
import android.widget.ListView;
import android.widget.TextView;
import com.google.android.material.textfield.MaterialAutoCompleteTextView;
import com.yiyi.cloud_phone.settings.AppPrefs;
import com.yiyi.cloud_phone.settings.AppThemeStore;
import android.widget.EditText;
import android.view.ViewGroup;
import android.view.inspector.WindowInspector;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.InputStream;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.concurrent.atomic.AtomicBoolean;
import org.junit.Test;
import org.junit.runner.RunWith;
import static org.junit.Assert.*;
import static org.junit.Assume.assumeTrue;

/** Run via scripts/test-android-routing.sh on a disposable emulator (public test cert generated per run). */
@RunWith(AndroidJUnit4.class)
public class DualEndpointEntryTest {
    @Test public void saveThroughEntryFormAutoFailoverAndShowRemoteLogin() throws Exception {
        assumeTrue("Dedicated local TLS test fixture required",
                "yes".equals(InstrumentationRegistry.getArguments().getString("routingFixture")));
        assumeTrue(Build.FINGERPRINT.contains("generic") || Build.MODEL.contains("sdk_gphone"));
        Context c = InstrumentationRegistry.getInstrumentation().getTargetContext();
        Context instrumentation = InstrumentationRegistry.getInstrumentation().getContext();
        String host = "10.0.2.2";
        try (InputStream in = instrumentation.getAssets().open("routing-test-cert.pem")) {
            X509Certificate cert = (X509Certificate) CertificateFactory.getInstance("X.509").generateCertificate(in);
            ServerTls.verifyAndTrust(host, 19443, cert, ServerTls.fingerprint(cert));
        }
        RoutePrefs.save(c, RoutePolicy.Mode.SINGLE, "", "");
        Intent intent = new Intent(c, MainActivity.class).putExtra(MainActivity.EXTRA_MANAGE_SERVER, true)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try (ActivityScenario<MainActivity> screen = ActivityScenario.launch(intent)) {
            // Drive the displayed native controls on the UI thread. Espresso's focus-based
            // gestures can target the IME/lock window instead of the activity on headless CI.
            screen.onActivity(activity -> assertTrue(activity.findViewById(R.id.buttonRouteProfiles).performClick()));
            screen.onActivity(activity -> {
                MaterialAutoCompleteTextView modes = routeForm().findViewById(R.id.routeMode);
                modes.showDropDown();
            });
            InstrumentationRegistry.getInstrumentation().waitForIdleSync();
            screen.onActivity(activity -> chooseMode(RoutePolicy.Mode.AUTO));
            screen.onActivity(activity -> {
                View form = routeForm();
                EditText lan = form.findViewById(R.id.routeLocal);
                EditText wan = form.findViewById(R.id.routeExternal);
                lan.setText("https://" + host + ":19442"); wan.setText("https://" + host + ":19443");
                assertTrue(form.getRootView().findViewById(android.R.id.button1).performClick());
            });
            long until = android.os.SystemClock.elapsedRealtime() + 25000;
            AtomicBoolean loggedOutAtSelectedOrigin = new AtomicBoolean();
            while (!loggedOutAtSelectedOrigin.get() && android.os.SystemClock.elapsedRealtime() < until) {
                screen.onActivity(a -> loggedOutAtSelectedOrigin.set(a.findViewById(R.id.loginPanel).isShown()
                        && RoutePrefs.activeLabel(a).startsWith("外网")));
                Thread.sleep(100);
            }
            assertTrue("Actual app entry should show login at the pinned remote HTTPS origin", loggedOutAtSelectedOrigin.get());
            assertEquals("https://" + host + ":19443", RoutePrefs.active(c));
            assertEquals(RoutePolicy.Mode.AUTO, RoutePrefs.mode(c));
        }
    }

    @Test public void blueBrandLoginIsReadableInBothAppThemes() throws Exception {
        assumeTrue("Disposable route CI fixture required",
                "yes".equals(InstrumentationRegistry.getArguments().getString("routingFixture"))
                && (Build.FINGERPRINT.contains("generic") || Build.MODEL.contains("sdk_gphone")));
        Instrumentation inst = InstrumentationRegistry.getInstrumentation();
        Context c = inst.getTargetContext();
        String previous = AppThemeStore.load(c);
        String host = "10.0.2.2";
        int port = 19443;
        try (InputStream in = inst.getContext().getAssets().open("routing-test-cert.pem")) {
            X509Certificate cert = (X509Certificate) CertificateFactory.getInstance("X.509").generateCertificate(in);
            ServerTls.verifyAndTrust(host, port, cert, ServerTls.fingerprint(cert));
        }
        try {
            for (String theme : new String[]{AppPrefs.THEME_LIGHT, AppPrefs.THEME_DARK}) {
                inst.runOnMainSync(() -> AppThemeStore.save(c, theme));
                RoutePrefs.save(c, RoutePolicy.Mode.SINGLE, "", "");
                RoutePrefs.activate(c, java.net.URI.create("https://" + host + ":" + port));
                SessionKeyStore.clear(c, host, port);
                Intent intent = new Intent(c, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                try (ActivityScenario<MainActivity> screen = ActivityScenario.launch(intent)) {
                    AtomicBoolean visible = new AtomicBoolean();
                    long until = android.os.SystemClock.elapsedRealtime() + 20000;
                    while (!visible.get() && android.os.SystemClock.elapsedRealtime() < until) {
                        screen.onActivity(a -> visible.set(a.findViewById(R.id.loginPanel).isShown()));
                        Thread.sleep(100);
                    }
                    assertTrue("Actual login panel visible", visible.get());
                    screen.onActivity(a -> {
                        com.google.android.material.button.MaterialButton login = a.findViewById(R.id.buttonLogin);
                        assertTrue(login.isShown() && login.isEnabled());
                        assertEquals(BrandThemeAssertions.primary(theme), login.getBackgroundTintList().getDefaultColor());
                        assertEquals(a.getColor(R.color.auth_primary_text), login.getCurrentTextColor());
                        BrandThemeAssertions.check(a, theme);
                    });
                    BrandThemeAssertions.capture("login", theme);
                }
            }
        } finally {
            inst.runOnMainSync(() -> AppThemeStore.save(c, previous));
        }
    }

    private static View routeForm() {
        for (View window : WindowInspector.getGlobalWindowViews()) {
            View form = window.findViewById(R.id.routeForm);
            if (form != null && form.isShown()) return form;
        }
        throw new AssertionError("Route dialog not visible");
    }

    private static void chooseMode(RoutePolicy.Mode mode) {
        int index = mode.ordinal();
        for (View window : WindowInspector.getGlobalWindowViews()) {
            ListView list = findList(window);
            if (list == null || !list.isShown() || list.getCount() != RoutePolicy.Mode.values().length) continue;
            View row = list.getChildAt(index - list.getFirstVisiblePosition());
            assertNotNull("Requested menu option must be visible", row);
            assertTrue("Route dropdown must deliver selection",
                    list.performItemClick(row, index, list.getItemIdAtPosition(index)));
            return;
        }
        throw new AssertionError("Route mode menu not visible");
    }

    private static ListView findList(View root) {
        if (root instanceof ListView) return (ListView) root;
        if (root instanceof ViewGroup) {
            ViewGroup group = (ViewGroup) root;
            for (int i=0; i<group.getChildCount(); i++) {
                ListView result = findList(group.getChildAt(i));
                if (result != null) return result;
            }
        }
        return null;
    }

    @Test public void themedDialogFollowsAppNotSystemAndCancelDoesNotSave() throws Exception {
        Instrumentation inst = InstrumentationRegistry.getInstrumentation();
        assumeTrue("Disposable route CI emulator only",
                "yes".equals(InstrumentationRegistry.getArguments().getString("routingFixture"))
                        && Build.VERSION.SDK_INT >= 29
                        && (Build.FINGERPRINT.contains("generic") || Build.MODEL.contains("sdk_gphone")));
        Context c = inst.getTargetContext();
        String previous = AppThemeStore.load(c);
        try {
            for (String theme : new String[]{AppPrefs.THEME_LIGHT, AppPrefs.THEME_DARK}) {
                inst.runOnMainSync(() -> AppThemeStore.save(c, theme));
                RoutePrefs.save(c, RoutePolicy.Mode.SINGLE, "", "");
                Intent intent = new Intent(c, MainActivity.class).putExtra(MainActivity.EXTRA_MANAGE_SERVER, true)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                try (ActivityScenario<MainActivity> screen = ActivityScenario.launch(intent)) {
                    screen.onActivity(a -> assertTrue(a.findViewById(R.id.buttonRouteProfiles).performClick()));
                    inst.waitForIdleSync();
                    int[] sample = new int[2], palette = new int[2];
                    screen.onActivity(a -> {
                        View form = routeForm();
                        boolean dark = AppPrefs.THEME_DARK.equals(theme);
                        assertEquals(dark, (form.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
                                == Configuration.UI_MODE_NIGHT_YES);
                        TextView status = form.findViewById(R.id.routeStatus);
                        assertEquals(a.getColor(R.color.auth_text_secondary), status.getCurrentTextColor());
                        assertTrue(form.findViewById(R.id.routeTestLocal).isShown());
                        assertTrue(form.getRootView().findViewById(android.R.id.button1).isShown());
                        // A quiet point inside the dialog's left padding, not the dimmed activity underneath.
                        form.getLocationOnScreen(sample);
                        int pad = Math.round(8 * form.getResources().getDisplayMetrics().density);
                        sample[0] += pad; sample[1] += pad;
                        palette[0] = a.getColor(R.color.auth_surface);
                        palette[1] = a.getColor(R.color.m3_surface_container_high);
                    });
                    try (ParcelFileDescriptor fd = inst.getUiAutomation().executeShellCommand(
                                    "screencap -p /data/local/tmp/cloud-phone-route-" + theme + ".png");
                         InputStream result = new ParcelFileDescriptor.AutoCloseInputStream(fd)) {
                        while (result.read() != -1) { /* Wait until the screenshot has been written. */ }
                    }
                    Bitmap frame = inst.getUiAutomation().takeScreenshot();
                    assertNotNull(frame);
                    Bitmap readable = frame.copy(Bitmap.Config.ARGB_8888, false);
                    int actual = readable.getPixel(sample[0], sample[1]);
                    readable.recycle();
                    frame.recycle();
                    assertTrue("Dialog fill " + Integer.toHexString(actual) + " outside app palette in " + theme,
                            closeColor(actual, palette[0]) || closeColor(actual, palette[1]));
                    screen.onActivity(a -> {
                        View form = routeForm();
                        ((EditText) form.findViewById(R.id.routeLocal)).setText("not-a-url");
                        assertTrue(form.findViewById(R.id.routeTestLocal).performClick());
                        assertNotNull(((EditText) form.findViewById(R.id.routeLocal)).getError());
                        assertTrue(form.getRootView().findViewById(android.R.id.button2).performClick());
                        assertEquals(RoutePolicy.Mode.SINGLE, RoutePrefs.mode(a));
                        assertNotEquals("not-a-url", RoutePrefs.local(a));
                    });
                }
            }
        } finally {
            inst.runOnMainSync(() -> AppThemeStore.save(c, previous));
        }
    }

    private static boolean closeColor(int actual, int reference) {
        return Math.abs(Color.red(actual)-Color.red(reference)) <= 12
                && Math.abs(Color.green(actual)-Color.green(reference)) <= 12
                && Math.abs(Color.blue(actual)-Color.blue(reference)) <= 12;
    }
}

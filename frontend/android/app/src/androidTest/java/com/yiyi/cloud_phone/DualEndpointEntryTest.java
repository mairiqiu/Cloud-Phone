package com.yiyi.cloud_phone;

import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.view.View;
import android.widget.Spinner;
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
                View form = null;
                for (View window : WindowInspector.getGlobalWindowViews())
                    if (window.findViewById(android.R.id.button1) != null && find(window, Spinner.class, null) != null) form = window;
                assertNotNull("Route settings dialog must be displayed by the real activity", form);
                Spinner modes = find(form, Spinner.class, null);
                int auto = -1;
                for (int i=0; i<modes.getCount(); i++)
                    if ("自动：内网优先，不通再走外网".equals(modes.getItemAtPosition(i))) auto=i;
                assertTrue("Auto mode must be selectable", auto>=0); modes.setSelection(auto);
                EditText lan = find(form, EditText.class, "https://nas.home.example:15173");
                EditText wan = find(form, EditText.class, "https://phone.example.com");
                assertNotNull(lan); assertNotNull(wan);
                lan.setText("https://" + host + ":19442"); wan.setText("https://" + host + ":19443");
                assertTrue(form.findViewById(android.R.id.button1).performClick());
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

    private static <T extends View> T find(View root, Class<T> type, String hint) {
        if (type.isInstance(root) && (hint == null || root instanceof EditText &&
                hint.contentEquals(((EditText) root).getHint()))) return type.cast(root);
        if (root instanceof ViewGroup) {
            ViewGroup group = (ViewGroup) root;
            for (int i=0; i<group.getChildCount(); i++) {
                T result = find(group.getChildAt(i), type, hint);
                if (result != null) return result;
            }
        }
        return null;
    }
}

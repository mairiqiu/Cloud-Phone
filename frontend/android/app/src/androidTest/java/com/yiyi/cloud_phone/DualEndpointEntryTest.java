package com.yiyi.cloud_phone;

import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.view.View;
import android.widget.Spinner;
import androidx.test.core.app.ActivityScenario;
import androidx.test.espresso.action.ViewActions;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.InputStream;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.concurrent.atomic.AtomicBoolean;
import org.junit.Test;
import org.junit.runner.RunWith;
import static androidx.test.espresso.Espresso.*;
import static androidx.test.espresso.matcher.ViewMatchers.*;
import static org.hamcrest.Matchers.*;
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
            onView(withId(R.id.buttonRouteProfiles)).perform(ViewActions.scrollTo(), ViewActions.click());
            onView(isAssignableFrom(Spinner.class)).perform(ViewActions.click());
            onData(is("自动：内网优先，不通再走外网")).perform(ViewActions.click());
            onView(withHint("https://nas.home.example:15173")).perform(ViewActions.replaceText("https://" + host + ":19442"));
            onView(withHint("https://phone.example.com")).perform(ViewActions.replaceText("https://" + host + ":19443"), ViewActions.closeSoftKeyboard());
            onView(withText("保存并连接")).perform(ViewActions.click());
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
}

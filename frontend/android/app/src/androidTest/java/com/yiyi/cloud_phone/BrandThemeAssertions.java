package com.yiyi.cloud_phone;

import android.content.Context;
import android.content.res.Configuration;
import android.graphics.Color;
import android.os.ParcelFileDescriptor;
import android.util.TypedValue;
import androidx.test.platform.app.InstrumentationRegistry;
import com.yiyi.cloud_phone.settings.AppPrefs;
import java.io.InputStream;
import static org.junit.Assert.*;

/** Verify resolved native color roles and WCAG normal-text contrast, not a mock UI. */
final class BrandThemeAssertions {
    static int primary(String theme) {
        return Color.parseColor(AppPrefs.THEME_DARK.equals(theme) ? "#80B6E8" : "#356EA7");
    }
    static void check(Context activity, String theme) {
        boolean dark = AppPrefs.THEME_DARK.equals(theme);
        assertEquals(dark, (activity.getResources().getConfiguration().uiMode &
            Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES);
        assertEquals(primary(theme), activity.getColor(R.color.auth_primary));
        TypedValue actual = new TypedValue();
        assertTrue(activity.getTheme().resolveAttribute(com.google.android.material.R.attr.colorPrimary, actual, true));
        int attrColor = actual.resourceId != 0 ? activity.getColor(actual.resourceId) : actual.data;
        assertEquals("Actual Material primary", primary(theme), attrColor);
        contrast(activity, R.color.auth_primary_text, R.color.auth_primary, "button");
        contrast(activity, R.color.brand_container_text, R.color.auth_accent_soft, "container");
        contrast(activity, R.color.auth_text_primary, R.color.auth_background, "main text");
        contrast(activity, R.color.auth_text_secondary, R.color.auth_surface, "supporting text");
        contrast(activity, R.color.auth_primary, R.color.auth_surface, "brand link");
        contrast(activity, R.color.auth_primary_dark, R.color.auth_accent_soft, "brand badge");
        contrast(activity, R.color.status_online_text, R.color.status_online_bg, "device online");
        contrast(activity, R.color.auth_text_secondary, R.color.status_offline_bg, "device offline");
        contrast(activity, R.color.cast_chrome_text_muted, R.color.auth_preview_bg, "preview placeholder");
        contrast(activity, R.color.cast_chrome_accent, R.color.auth_preview_bg, "preview controls");
        contrast(activity, R.color.white, R.color.group_role_follower, "group follower");
        contrast(activity, R.color.white, R.color.group_role_master, "group master");
        contrast(activity, R.color.white, R.color.log_level_warning, "warning badge");
        contrast(activity, R.color.white, R.color.log_level_error, "error badge");
        contrast(activity, R.color.white, R.color.log_level_info, "info badge");
        contrast(activity, R.color.white, R.color.log_level_debug, "debug badge");
        int online = activity.getColor(R.color.status_online_text);
        assertTrue("Online state remains green", Color.green(online) > Color.blue(online)
                && Color.green(online) > Color.red(online));
    }
    private static void contrast(Context c, int first, int second, String role) {
        double l1 = Color.luminance(c.getColor(first));
        double l2 = Color.luminance(c.getColor(second));
        double ratio = (Math.max(l1, l2) + .05) / (Math.min(l1, l2) + .05);
        assertTrue(role + " contrast " + ratio + " < 4.5:1", ratio >= 4.5);
    }
    static void capture(String page, String theme) throws Exception {
        InstrumentationRegistry.getInstrumentation().waitForIdleSync();
        // This contains only synthetic emulator fixture data.
        String file = "/data/local/tmp/cloud-phone-brand-" + page + "-" + theme + ".png";
        try (ParcelFileDescriptor fd = InstrumentationRegistry.getInstrumentation().getUiAutomation()
                    .executeShellCommand("screencap -p " + file);
             InputStream result = new ParcelFileDescriptor.AutoCloseInputStream(fd)) {
            while (result.read() != -1) { /* wait for screenshot */ }
        }
    }
}

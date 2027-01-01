package com.yiyi.cloud_phone;

import android.app.Activity;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Spinner;
import android.widget.TextView;
import androidx.appcompat.app.AlertDialog;
import java.net.URI;
import java.util.concurrent.Executor;

/** Editing a test address never activates it; selection probes are credential-free. */
final class RouteDialog {
    private final Activity a;
    private final Executor executor;
    private final Runnable saved;
    private EditText local, external;
    private TextView status;
    private Spinner modes;
    private AlertDialog dialog;
    private int testGeneration;

    RouteDialog(Activity a, Executor executor, Runnable saved) {
        this.a = a; this.executor = executor; this.saved = saved;
    }
    void show(String suggestedLocal) {
        LinearLayout pane = new LinearLayout(a);
        pane.setOrientation(LinearLayout.VERTICAL);
        int dp = (int)(20 * a.getResources().getDisplayMetrics().density);
        pane.setPadding(dp, dp / 2, dp, dp / 2);
        modes = new Spinner(a);
        String[] labels = {"单地址（原配置）", "自动：内网优先，不通再走外网", "仅内网", "仅外网"};
        ArrayAdapter<String> items = new ArrayAdapter<>(a, android.R.layout.simple_spinner_item, labels);
        items.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
        modes.setAdapter(items);
        RoutePolicy.Mode previous = RoutePrefs.mode(a);
        modes.setSelection(previous.ordinal());
        pane.addView(modes);
        local = field(pane, "内网 HTTPS 地址", "https://nas.home.example:15173",
                RoutePrefs.local(a).isEmpty() ? suggestedLocal : RoutePrefs.local(a));
        external = field(pane, "外网 HTTPS 地址", "https://phone.example.com", RoutePrefs.external(a));
        status = new TextView(a); pane.addView(status);
        status.setText("两个入口都应指向同一套 Cloud-Phone。每个地址独立验证证书和登录；不需要填写手机 ADB 地址。");
        ScrollView scroll = new ScrollView(a); scroll.addView(pane);
        dialog = new AlertDialog.Builder(a).setTitle("内外网连接").setView(scroll)
                .setNegativeButton(android.R.string.cancel, null).setPositiveButton("保存并连接", null).create();
        dialog.show();
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            try {
                RoutePrefs.save(a, RoutePolicy.Mode.values()[modes.getSelectedItemPosition()],
                        local.getText().toString(), external.getText().toString());
                dialog.dismiss();
                saved.run();
            } catch (IllegalArgumentException e) { status.setText(e.getMessage()); }
        });
    }

    private EditText field(LinearLayout pane, String label, String example, String value) {
        TextView title = new TextView(a); title.setText(label); pane.addView(title);
        EditText edit = new EditText(a);
        edit.setSingleLine(true); edit.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        edit.setHint(example); edit.setText(value); pane.addView(edit);
        Button test = new Button(a); test.setText("测试" + label.substring(0, 2)); pane.addView(test);
        test.setOnClickListener(v -> {
            final URI u;
            try { u = RoutePolicy.origin(edit.getText().toString()); }
            catch (IllegalArgumentException e) { edit.setError(e.getMessage()); return; }
            final int ticket = ++testGeneration;
            status.setText("正在检测 " + u);
            executor.execute(() -> {
                String text;
                try { RouteProbe.check(u); text = "Cloud-Phone 可连接：" + u; }
                catch (Exception e) {
                    text = ServerTls.isTlsFailure(e)
                            ? "证书未通过校验，保存后在对应地址核对证书指纹。" : "连接失败：" + e.getMessage();
                }
                final String result = text;
                new Handler(Looper.getMainLooper()).post(() -> {
                    if (dialog.isShowing() && ticket == testGeneration && !a.isDestroyed()) status.setText(result);
                });
            });
        });
        return edit;
    }
}

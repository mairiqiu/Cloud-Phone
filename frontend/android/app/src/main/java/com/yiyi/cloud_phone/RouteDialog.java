package com.yiyi.cloud_phone;

import android.app.Activity;
import android.os.Handler;
import android.os.Looper;
import android.view.LayoutInflater;
import android.view.View;
import android.widget.EditText;
import android.widget.TextView;
import androidx.appcompat.app.AlertDialog;
import com.google.android.material.dialog.MaterialAlertDialogBuilder;
import com.google.android.material.textfield.MaterialAutoCompleteTextView;
import java.net.URI;
import java.util.concurrent.Executor;

/** Editing a test address never activates it; selection probes are credential-free. */
final class RouteDialog {
    private final Activity a;
    private final Executor executor;
    private final Runnable saved;
    private EditText local, external;
    private TextView status;
    private RoutePolicy.Mode selectedMode;
    private AlertDialog dialog;
    private int testGeneration;

    RouteDialog(Activity a, Executor executor, Runnable saved) {
        this.a = a; this.executor = executor; this.saved = saved;
    }
    void show(String suggestedLocal) {
        MaterialAlertDialogBuilder builder = new MaterialAlertDialogBuilder(a);
        View form = LayoutInflater.from(builder.getContext()).inflate(R.layout.dialog_route_profiles, null);
        MaterialAutoCompleteTextView modes = form.findViewById(R.id.routeMode);
        String[] labels = a.getResources().getStringArray(R.array.route_mode_labels);
        modes.setSimpleItems(labels);
        selectedMode = RoutePrefs.mode(a);
        modes.setText(labels[selectedMode.ordinal()], false);
        modes.setOnItemClickListener((parent, row, position, id) ->
                selectedMode = RoutePolicy.Mode.values()[position]);
        local = form.findViewById(R.id.routeLocal);
        external = form.findViewById(R.id.routeExternal);
        local.setText(RoutePrefs.local(a).isEmpty() ? suggestedLocal : RoutePrefs.local(a));
        external.setText(RoutePrefs.external(a));
        status = form.findViewById(R.id.routeStatus);
        bindTest(form.findViewById(R.id.routeTestLocal), local);
        bindTest(form.findViewById(R.id.routeTestExternal), external);
        dialog = builder.setTitle(R.string.route_dialog_title).setView(form)
                .setNegativeButton(android.R.string.cancel, null).setPositiveButton(R.string.route_save, null).create();
        dialog.show();
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            try {
                RoutePrefs.save(a, selectedMode,
                        local.getText().toString(), external.getText().toString());
                dialog.dismiss();
                saved.run();
            } catch (IllegalArgumentException e) { status.setText(e.getMessage()); }
        });
    }

    private void bindTest(View test, EditText edit) {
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
    }
}

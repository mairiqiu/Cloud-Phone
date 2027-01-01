package com.yiyi.cloud_phone;

import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.TextUtils;
import android.view.View;
import android.widget.LinearLayout;
import android.widget.EditText;
import android.text.InputType;
import androidx.appcompat.app.AlertDialog;
import java.security.cert.X509Certificate;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import androidx.activity.EdgeToEdge;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;

import com.google.android.material.button.MaterialButton;
import com.google.android.material.dialog.MaterialAlertDialogBuilder;
import com.google.android.material.textfield.TextInputEditText;

import java.io.IOException;
import java.net.CookieHandler;
import java.net.CookieManager;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class MainActivity extends AppCompatActivity {
    public static final String EXTRA_MANAGE_SERVER = "manage_server";

    private static final String PREF_NAME = "cloud_phone_settings";
    private static final String KEY_SERVER_HOST = "server_host";
    private static final String KEY_SERVER_PORT = "server_port";
    // http / https：后端上 TLS 后客户端按此切换 scheme，默认 http 保持向后兼容
    private static final String KEY_SERVER_SCHEME = "server_scheme";

    private LinearLayout serverPanel;
    private LinearLayout authContainer;
    private LinearLayout loginPanel;
    private LinearLayout setupPanel;
    private TextView textServerStatus;
    private TextView textAuthEyebrow;
    private TextView textAuthTitle;
    private TextView textAuthIntro;
    private ProgressBar progressAuth;
    private TextInputEditText editServerHost;
    private TextInputEditText editServerPort;
    private TextInputEditText editLoginPassword;
    private TextInputEditText editNewPassword;
    private TextInputEditText editConfirmPassword;
    private MaterialButton buttonLogin;
    private MaterialButton buttonSavePassword;

    private final AuthApiClient authApiClient = new AuthApiClient();
    private final ExecutorService networkExecutor = Executors.newSingleThreadExecutor();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private int connectionAttempt;
    private String pendingCurrentPassword = AuthApiClient.DEFAULT_PASSWORD;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        RoutePrefs.bindCookies(this);

        EdgeToEdge.enable(this);
        setContentView(R.layout.activity_main);
        ViewCompat.setOnApplyWindowInsetsListener(findViewById(R.id.main), (v, insets) -> {
            Insets systemBars = insets.getInsets(WindowInsetsCompat.Type.systemBars());
            v.setPadding(systemBars.left, systemBars.top, systemBars.right, systemBars.bottom);
            return insets;
        });

        bindViews();
        bindEvents();
        loadServerConfig();
        if (getIntent().getBooleanExtra(EXTRA_MANAGE_SERVER, false)) {
            forceServerSettingsMode(getString(R.string.settings_change_server_intro));
            return;
        }
        forceServerSettingsMode(getString(R.string.server_status_checking));
        checkServerAndContinue();
    }

    private void bindViews() {
        serverPanel = findViewById(R.id.serverPanel);
        authContainer = findViewById(R.id.authContainer);
        loginPanel = findViewById(R.id.loginPanel);
        setupPanel = findViewById(R.id.setupPanel);
        textServerStatus = findViewById(R.id.textServerStatus);
        textAuthEyebrow = findViewById(R.id.textAuthEyebrow);
        textAuthTitle = findViewById(R.id.textAuthTitle);
        textAuthIntro = findViewById(R.id.textAuthIntro);
        progressAuth = findViewById(R.id.progressAuth);
        editServerHost = findViewById(R.id.editServerHost);
        editServerPort = findViewById(R.id.editServerPort);
        editLoginPassword = findViewById(R.id.editLoginPassword);
        editNewPassword = findViewById(R.id.editNewPassword);
        editConfirmPassword = findViewById(R.id.editConfirmPassword);
        buttonLogin = findViewById(R.id.buttonLogin);
        buttonSavePassword = findViewById(R.id.buttonSavePassword);
    }

    private void bindEvents() {
        findViewById(R.id.buttonRouteProfiles).setOnClickListener(v -> {
            // Invalidate any in-flight profile probe before the user edits addresses.
            ++connectionAttempt;
            String current = RoutePrefs.active(this);
            new RouteDialog(this, networkExecutor, () -> {
                loadServerConfig();
                forceServerSettingsMode(getString(R.string.server_status_checking));
                if (RoutePrefs.mode(this) != RoutePolicy.Mode.SINGLE) checkServerAndContinue();
            }).show(current.startsWith("https://") ? current : "");
        });
        findViewById(R.id.buttonSaveServer).setOnClickListener(v -> {
            if (!saveServerConfigFromInput()) {
                return;
            }
            textServerStatus.setText(getString(R.string.server_saved_and_checking));
            checkServerAndContinue();
        });

        buttonLogin.setOnClickListener(v -> submitLogin());
        buttonSavePassword.setOnClickListener(v -> submitPasswordSetup());
    }

    private void loadServerConfig() {
        String host = getSharedPreferences(PREF_NAME, MODE_PRIVATE)
                .getString(KEY_SERVER_HOST, LanServerDefaults.defaultHost());
        int port = getSharedPreferences(PREF_NAME, MODE_PRIVATE)
                .getInt(KEY_SERVER_PORT, LanServerDefaults.DEFAULT_PORT);
        String scheme = getSharedPreferences(PREF_NAME, MODE_PRIVATE)
                .getString(KEY_SERVER_SCHEME, ServerUrl.SCHEME_HTTP);
        ServerUrl.setEndpointScheme(host, port, scheme);
        editServerHost.setText(ServerUrl.isHttps() ? "https://" + host : host);
        editServerPort.setText(String.valueOf(port));
        boolean dual = RoutePrefs.mode(this) != RoutePolicy.Mode.SINGLE;
        findViewById(R.id.serverHostLayout).setVisibility(dual ? View.GONE : View.VISIBLE);
        findViewById(R.id.serverPortLayout).setVisibility(dual ? View.GONE : View.VISIBLE);
        findViewById(R.id.buttonSaveServer).setVisibility(dual ? View.GONE : View.VISIBLE);
        ((MaterialButton) findViewById(R.id.buttonRouteProfiles)).setText(dual
                ? "内外网连接设置 · " + RoutePrefs.modeLabel(this) : "配置内外网双地址");
    }

    private boolean saveServerConfigFromInput() {
        ServerUrl.Split split = ServerUrl.splitInput(valueOf(editServerHost));
        String host = split.host;
        String portText = valueOf(editServerPort);
        if (host.isEmpty()) {
            editServerHost.setError(getString(R.string.server_host_hint));
            return false;
        }
        int port;
        try {
            port = Integer.parseInt(portText);
        } catch (NumberFormatException error) {
            editServerPort.setError(getString(R.string.server_invalid_port));
            return false;
        }
        if (port < 1 || port > 65535) {
            editServerPort.setError(getString(R.string.server_invalid_port));
            return false;
        }
        try {
            new okhttp3.HttpUrl.Builder().scheme(split.scheme).host(host).port(port).build();
        } catch (IllegalArgumentException error) {
            editServerHost.setError(getString(R.string.server_invalid_host));
            return false;
        }
        android.content.SharedPreferences prefs = getSharedPreferences(PREF_NAME, MODE_PRIVATE);
        String previousHost = prefs.getString(KEY_SERVER_HOST, "");
        int previousPort = prefs.getInt(KEY_SERVER_PORT, LanServerDefaults.DEFAULT_PORT);
        String previousScheme = prefs.getString(KEY_SERVER_SCHEME, ServerUrl.SCHEME_HTTP);
        prefs.edit()
                .putString(KEY_SERVER_HOST, host)
                .putInt(KEY_SERVER_PORT, port)
                .putString(KEY_SERVER_SCHEME, split.scheme)
                .apply();
        // 协议变化会让已保存的 Cookie 失效（域相同但 Secure 语义不同），一并清掉
        ServerUrl.setEndpointScheme(host, port, split.scheme);
        RoutePrefs.bindCookies(this);
        if (!previousHost.isEmpty()
                && (!previousHost.equals(host) || previousPort != port
                        || !previousScheme.equals(split.scheme))) {
            SavedPasswordStore.clear(this, previousHost, previousPort);
            SessionKeyStore.clear(this);
            CookieHandler handler = CookieHandler.getDefault();
            if (handler instanceof CookieManager) ((CookieManager) handler).getCookieStore().removeAll();
        }
        return true;
    }

    private ServerUrl.Split currentServerInput() {
        return ServerUrl.splitInput(valueOf(editServerHost));
    }

    private boolean isCurrent(ServerEndpoint endpoint, int attempt) {
        if (isFinishing() || isDestroyed() || attempt != connectionAttempt) return false;
        ServerUrl.Split split = currentServerInput();
        try {
            return endpoint.host.equals(split.host) && endpoint.scheme.equals(split.scheme)
                    && endpoint.port == Integer.parseInt(valueOf(editServerPort));
        } catch (NumberFormatException error) { return false; }
    }

    private void checkServerAndContinue() {
        if (RoutePrefs.mode(this) == RoutePolicy.Mode.SINGLE) { checkSingleServer(); return; }
        final RoutePolicy profiles;
        try { profiles = RoutePrefs.read(this); }
        catch (IllegalArgumentException ex) { forceServerSettingsMode(ex.getMessage()); return; }
        final int attempt = ++connectionAttempt;
        final long net = RoutePrefs.network(this);
        textServerStatus.setText("正在检测 · " + RoutePrefs.modeLabel(this));
        networkExecutor.execute(() -> {
            RoutePolicy.Result result = profiles.select(RouteProbe::check);
            mainHandler.post(() -> {
                if (isFinishing() || isDestroyed() || attempt != connectionAttempt) return;
                if (profiles.mode == RoutePolicy.Mode.AUTO && net != RoutePrefs.network(this)) {
                    checkServerAndContinue(); return;
                }
                if (result.failure != null && !ServerTls.isTlsFailure(result.failure)) {
                    String used = result.origin.equals(profiles.external) ? "外网" : "内网";
                    forceServerSettingsMode(used + "连接失败：" + result.failure.getMessage());
                    return;
                }
                RoutePrefs.activate(this, result.origin);
                loadServerConfig();
                RoutePrefs.checked(net);
                if (result.failure == null) beginAuthFlow(result.origin.getHost(), result.origin.getPort());
                else {
                    ServerEndpoint endpoint = readServerEndpoint();
                    if (endpoint != null) networkExecutor.execute(() -> inspectFailedTls(endpoint, attempt));
                }
            });
        });
    }

    private void checkSingleServer() {
        ServerEndpoint endpoint = readServerEndpoint();
        if (endpoint == null) return;
        ServerUrl.setEndpointScheme(endpoint.host, endpoint.port, endpoint.scheme);
        final int attempt = ++connectionAttempt;
        textServerStatus.setText(R.string.server_status_checking);
        networkExecutor.execute(() -> {
            try {
                boolean online = pingServer(endpoint);
                mainHandler.post(() -> {
                    if (!isCurrent(endpoint, attempt)) return;
                    if (online) beginAuthFlow(endpoint.host, endpoint.port);
                    else forceServerSettingsMode(getString(R.string.server_status_offline));
                });
            } catch (IOException error) {
                if (ServerUrl.SCHEME_HTTPS.equals(endpoint.scheme) && ServerTls.isTlsFailure(error)) {
                    inspectFailedTls(endpoint, attempt);
                } else {
                    mainHandler.post(() -> {
                        if (isCurrent(endpoint, attempt)) forceServerSettingsMode(getString(R.string.server_status_offline));
                    });
                }
            }
        });
    }

    /** Only offer explicit trust after a real TLS failure. Inspection never completes TLS
     * and never sends a password, cookie or other application payload. */
    private void inspectFailedTls(ServerEndpoint endpoint, int attempt) {
        String oldFingerprint = "";
        boolean hadPin = false;
        try {
            hadPin = ServerTls.hasPin(endpoint.host, endpoint.port);
            oldFingerprint = ServerTls.savedFingerprint(endpoint.host, endpoint.port);
        } catch (IOException ignored) {
            // Corrupt persisted pins may be forgotten only by explicit user action.
        }
        final boolean pinned = hadPin;
        final String previous = oldFingerprint;
        try {
            X509Certificate certificate = ServerTls.inspect(endpoint.host, endpoint.port);
            String fingerprint = ServerTls.fingerprint(certificate);
            mainHandler.post(() -> {
                if (!isCurrent(endpoint, attempt)) return;
                forceServerSettingsMode(getString(R.string.server_tls_untrusted));
                if (fingerprint.equals(previous)) {
                    showTlsFailure(endpoint, attempt, pinned);
                } else {
                    showCertificateTrustDialog(endpoint, attempt, certificate, fingerprint, previous, pinned);
                }
            });
        } catch (Exception error) {
            mainHandler.post(() -> {
                if (!isCurrent(endpoint, attempt)) return;
                showTlsFailure(endpoint, attempt, pinned);
            });
        }
    }

    private void showTlsFailure(ServerEndpoint endpoint, int attempt, boolean pinned) {
        forceServerSettingsMode(getString(R.string.server_tls_invalid));
        if (!pinned) return;
        new MaterialAlertDialogBuilder(this).setTitle(R.string.server_tls_title)
                .setMessage(R.string.server_tls_invalid_explanation)
                .setNegativeButton(android.R.string.cancel, null)
                .setNeutralButton(R.string.server_tls_forget, (dialog, which) -> confirmForget(endpoint, attempt))
                .show();
    }

    private void showCertificateTrustDialog(ServerEndpoint endpoint, int attempt, X509Certificate certificate,
                                            String fingerprint, String previous, boolean pinned) {
        MaterialAlertDialogBuilder builder = new MaterialAlertDialogBuilder(this);
        Context dialogContext = builder.getContext();
        EditText input = new androidx.appcompat.widget.AppCompatEditText(dialogContext);
        input.setSingleLine(false);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        input.setHint(R.string.server_tls_fingerprint_hint);
        LinearLayout panel = new LinearLayout(dialogContext);
        panel.setOrientation(LinearLayout.VERTICAL);
        int pad = (int) (20 * getResources().getDisplayMetrics().density);
        panel.setPadding(pad, 0, pad, 0);
        TextView details = new com.google.android.material.textview.MaterialTextView(dialogContext);
        details.setText(getString(R.string.server_tls_details, endpoint.host + ":" + endpoint.port, fingerprint)
                + (pinned ? "\n\n" + getString(R.string.server_tls_changed, previous) : ""));
        details.setTextIsSelectable(true);
        panel.addView(details);
        panel.addView(input);
        builder.setTitle(R.string.server_tls_title).setView(panel)
                .setNegativeButton(android.R.string.cancel, null)
                .setPositiveButton(R.string.server_tls_verify, null);
        if (pinned) builder.setNeutralButton(R.string.server_tls_forget,
                (dialog, which) -> confirmForget(endpoint, attempt));
        AlertDialog dialog = builder.create();
        dialog.setOnShowListener(ignored -> dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            if (!isCurrent(endpoint, attempt)) { dialog.dismiss(); return; }
            String entered = input.getText().toString();
            try {
                if (!ServerTls.matchesFingerprint(certificate, entered)) {
                    input.setError(getString(R.string.server_tls_fingerprint_mismatch));
                    return;
                }
            } catch (Exception error) {
                input.setError(getString(R.string.server_tls_fingerprint_mismatch));
                return;
            }
            dialog.dismiss();
            textServerStatus.setText(R.string.server_tls_verifying);
            networkExecutor.execute(() -> {
                try {
                    ServerTls.verifyAndTrust(endpoint.host, endpoint.port, certificate, entered);
                    mainHandler.post(() -> {
                        clearEndpointCredentials(endpoint);
                        if (isCurrent(endpoint, attempt)) checkServerAndContinue();
                    });
                } catch (Exception error) {
                    mainHandler.post(() -> {
                        if (isCurrent(endpoint, attempt)) forceServerSettingsMode(getString(R.string.server_tls_verify_failed));
                    });
                }
            });
        }));
        dialog.show();
    }

    private void clearEndpointCredentials(ServerEndpoint endpoint) {
        SavedPasswordStore.clear(this, endpoint.host, endpoint.port);
        SessionKeyStore.clear(this, endpoint.host, endpoint.port);
        CookieHandler cookieHandler = CookieHandler.getDefault();
        java.net.URI verified = java.net.URI.create(ServerUrl.httpBase(endpoint.host, endpoint.port));
        if (cookieHandler instanceof OriginCookieManager && ((OriginCookieManager) cookieHandler).matches(verified)) {
            ((OriginCookieManager) cookieHandler).getCookieStore().removeAll();
            editLoginPassword.setText("");
        }
    }

    private void confirmForget(ServerEndpoint endpoint, int attempt) {
        new MaterialAlertDialogBuilder(this).setTitle(R.string.server_tls_forget)
                .setMessage(R.string.server_tls_forget_confirm)
                .setNegativeButton(android.R.string.cancel, null)
                .setPositiveButton(R.string.server_tls_forget, (dialog, which) -> {
                    if (!isCurrent(endpoint, attempt)) return;
                    try {
                        ServerTls.forget(endpoint.host, endpoint.port);
                        clearEndpointCredentials(endpoint);
                        checkServerAndContinue();
                    } catch (IOException e) {
                        forceServerSettingsMode(getString(R.string.server_tls_verify_failed));
                    }
                }).show();
    }

    private void beginAuthFlow(String host, int port) {
        serverPanel.setVisibility(View.GONE);
        authContainer.setVisibility(View.VISIBLE);
        textServerStatus.setText(getString(R.string.server_status_online) + " · " + RoutePrefs.activeLabel(this));
        hideAuthPanels();
        setAuthLoading(true);

        networkExecutor.execute(() -> {
            try {
                AuthApiClient.SessionStatus status = authApiClient.fetchSession(MainActivity.this, host, port);
                if (status.authenticated) {
                    mainHandler.post(() -> {
                        setAuthLoading(false);
                        openConsole();
                    });
                    return;
                }
                if (!status.passwordConfigured) {
                    mainHandler.post(() -> {
                        setAuthLoading(false);
                        showFirstTimeSetup();
                    });
                    return;
                }
                String savedPassword = SavedPasswordStore.load(MainActivity.this, host, port);
                if (!savedPassword.isEmpty()) {
                    mainHandler.post(() ->
                            textAuthIntro.setText(getString(R.string.auth_auto_signing_in)));
                    try {
                        AuthApiClient.AuthResult loginResult = authApiClient.login(
                                MainActivity.this,
                                host,
                                port,
                                savedPassword
                        );
                        mainHandler.post(() -> {
                            setAuthLoading(false);
                            handleLoginResult(loginResult, savedPassword, host, port, true);
                        });
                    } catch (Exception error) {
                        mainHandler.post(() -> {
                            if (ServerTls.isTlsFailure(error)) {
                                forceServerSettingsMode(getString(R.string.server_tls_invalid));
                                return;
                            }
                            SavedPasswordStore.clear(MainActivity.this, host, port);
                            setAuthLoading(false);
                            toast(getString(R.string.auth_auto_login_failed));
                            showLoginForm();
                        });
                    }
                    return;
                }
                mainHandler.post(() -> {
                    setAuthLoading(false);
                    showLoginForm();
                });
            } catch (Exception error) {
                mainHandler.post(() -> {
                    if (ServerTls.isTlsFailure(error)) {
                        forceServerSettingsMode(getString(R.string.server_tls_invalid));
                        return;
                    }
                    setAuthLoading(false);
                    showLoginForm();
                    toast(getString(R.string.auth_message_session_failed));
                });
            }
        });
    }

    private void submitLogin() {
        String password = valueOf(editLoginPassword);
        if (password.isEmpty()) {
            editLoginPassword.setError(getString(R.string.auth_enter_password));
            return;
        }

        ServerEndpoint endpoint = readServerEndpoint();
        if (endpoint == null) {
            return;
        }

        setAuthLoading(true);
        buttonLogin.setEnabled(false);
        networkExecutor.execute(() -> {
            try {
                AuthApiClient.AuthResult result = authApiClient.login(
                        MainActivity.this,
                        endpoint.host,
                        endpoint.port,
                        password
                );
                mainHandler.post(() -> {
                    setAuthLoading(false);
                    buttonLogin.setEnabled(true);
                    handleLoginResult(result, password, endpoint.host, endpoint.port, false);
                });
            } catch (Exception error) {
                mainHandler.post(() -> {
                    setAuthLoading(false);
                    buttonLogin.setEnabled(true);
                    if (ServerTls.isTlsFailure(error)) forceServerSettingsMode(getString(R.string.server_tls_invalid));
                    else toast(getString(R.string.auth_message_login_failed));
                });
            }
        });
    }

    private void submitPasswordSetup() {
        String nextPassword = valueOf(editNewPassword);
        String confirmPassword = valueOf(editConfirmPassword);
        if (nextPassword.length() < 6) {
            editNewPassword.setError(getString(R.string.auth_message_password_too_short));
            return;
        }
        if (!nextPassword.equals(confirmPassword)) {
            editConfirmPassword.setError(getString(R.string.auth_message_password_mismatch));
            return;
        }

        ServerEndpoint endpoint = readServerEndpoint();
        if (endpoint == null) {
            return;
        }

        setAuthLoading(true);
        buttonSavePassword.setEnabled(false);
        String currentPassword = pendingCurrentPassword;
        networkExecutor.execute(() -> {
            try {
                AuthApiClient.AuthResult result = authApiClient.changePassword(
                        MainActivity.this,
                        endpoint.host,
                        endpoint.port,
                        currentPassword,
                        nextPassword
                );
                mainHandler.post(() -> {
                    setAuthLoading(false);
                    buttonSavePassword.setEnabled(true);
                    if (!result.success || !result.authenticated) {
                        toast(TextUtils.isEmpty(result.message)
                                ? getString(R.string.auth_message_setup_failed)
                                : result.message);
                        return;
                    }
                    editNewPassword.setText("");
                    editConfirmPassword.setText("");
                    editLoginPassword.setText("");
                    SavedPasswordStore.save(
                            MainActivity.this,
                            endpoint.host,
                            endpoint.port,
                            nextPassword
                    );
                    SessionKeyStore.save(MainActivity.this, endpoint.host, endpoint.port, result.encryptionKey);
                    toast(getString(R.string.auth_message_setup_success));
                    openConsole();
                });
            } catch (Exception error) {
                mainHandler.post(() -> {
                    setAuthLoading(false);
                    buttonSavePassword.setEnabled(true);
                    if (ServerTls.isTlsFailure(error)) forceServerSettingsMode(getString(R.string.server_tls_invalid));
                    else toast(getString(R.string.auth_message_setup_failed));
                });
            }
        });
    }

    private void handleLoginResult(
            AuthApiClient.AuthResult result,
            String password,
            String host,
            int port,
            boolean autoAttempt
    ) {
        if (!result.success) {
            if (autoAttempt) {
                SavedPasswordStore.clear(this, host, port);
                toast(getString(R.string.auth_auto_login_failed));
                showLoginForm();
                return;
            }
            toast(TextUtils.isEmpty(result.message)
                    ? getString(R.string.auth_message_login_failed)
                    : result.message);
            return;
        }
        if (result.requiresPasswordChange) {
            pendingCurrentPassword = password;
            SavedPasswordStore.clear(this, host, port);
            showForcedPasswordSetup();
            return;
        }
        if (result.authenticated) {
            SavedPasswordStore.save(this, host, port, password);
            SessionKeyStore.save(this, host, port, result.encryptionKey);
            editLoginPassword.setText("");
            openConsole();
            return;
        }
        if (autoAttempt) {
            SavedPasswordStore.clear(this, host, port);
            toast(getString(R.string.auth_auto_login_failed));
            showLoginForm();
            return;
        }
        toast(getString(R.string.auth_message_login_failed));
    }

    private void showFirstTimeSetup() {
        pendingCurrentPassword = AuthApiClient.DEFAULT_PASSWORD;
        textAuthEyebrow.setText(R.string.auth_eyebrow_setup);
        textAuthTitle.setText(R.string.auth_setup_title);
        textAuthIntro.setText(R.string.auth_setup_intro);
        loginPanel.setVisibility(View.GONE);
        setupPanel.setVisibility(View.VISIBLE);
    }

    private void showForcedPasswordSetup() {
        textAuthEyebrow.setText(R.string.auth_eyebrow_setup);
        textAuthTitle.setText(R.string.auth_setup_title);
        textAuthIntro.setText(R.string.auth_setup_intro);
        loginPanel.setVisibility(View.GONE);
        setupPanel.setVisibility(View.VISIBLE);
    }

    private void showLoginForm() {
        textAuthEyebrow.setText(R.string.auth_eyebrow_login);
        textAuthTitle.setText(R.string.auth_login_title);
        textAuthIntro.setText(R.string.auth_login_intro);
        setupPanel.setVisibility(View.GONE);
        loginPanel.setVisibility(View.VISIBLE);
    }

    private void hideAuthPanels() {
        loginPanel.setVisibility(View.GONE);
        setupPanel.setVisibility(View.GONE);
    }

    private void openConsole() {
        startActivity(new Intent(this, ConsoleActivity.class));
        finish();
    }

    private void setAuthLoading(boolean loading) {
        progressAuth.setVisibility(loading ? View.VISIBLE : View.GONE);
        buttonLogin.setEnabled(!loading);
        buttonSavePassword.setEnabled(!loading);
    }

    private void forceServerSettingsMode(String statusText) {
        serverPanel.setVisibility(View.VISIBLE);
        authContainer.setVisibility(View.GONE);
        hideAuthPanels();
        setAuthLoading(false);
        textServerStatus.setText(statusText);
    }

    private ServerEndpoint readServerEndpoint() {
        ServerUrl.Split split = currentServerInput();
        String portText = valueOf(editServerPort);
        try {
            int port = Integer.parseInt(portText);
            new okhttp3.HttpUrl.Builder().scheme(split.scheme).host(split.host).port(port).build();
            return new ServerEndpoint(split.host, port, split.scheme);
        } catch (IllegalArgumentException error) {
            forceServerSettingsMode(getString(R.string.server_status_offline));
            return null;
        }
    }

    private boolean pingServer(ServerEndpoint endpoint) throws IOException {
        okhttp3.HttpUrl url = new okhttp3.HttpUrl.Builder().scheme(endpoint.scheme).host(endpoint.host)
                .port(endpoint.port).addPathSegments("api/ping").build();
        okhttp3.Request request = new okhttp3.Request.Builder().url(url).build();
        okhttp3.OkHttpClient client = ServerTls.clientForRequest(new okhttp3.OkHttpClient.Builder()
                .connectTimeout(5, java.util.concurrent.TimeUnit.SECONDS)
                .readTimeout(5, java.util.concurrent.TimeUnit.SECONDS)
                .cookieJar(okhttp3.CookieJar.NO_COOKIES).build(), request);
        try (okhttp3.Response response = client.newCall(request).execute()) {
            return response.isSuccessful();
        } finally {
            client.connectionPool().evictAll();
            client.dispatcher().executorService().shutdown();
        }
    }

    private String valueOf(TextInputEditText input) {
        if (input.getText() == null) {
            return "";
        }
        return input.getText().toString().trim();
    }

    private void toast(String message) {
        Toast.makeText(this, message, Toast.LENGTH_SHORT).show();
    }

    @Override
    protected void onDestroy() {
        networkExecutor.shutdownNow();
        super.onDestroy();
    }

    private static final class ServerEndpoint {
        final String host;
        final int port;
        final String scheme;

        ServerEndpoint(String host, int port, String scheme) {
            this.host = host;
            this.port = port;
            this.scheme = scheme;
        }
    }
}

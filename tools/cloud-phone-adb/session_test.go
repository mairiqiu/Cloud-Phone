package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestPrivateSessionStorageAndSymlinkGuard(t *testing.T) {
	d := t.TempDir()
	path := filepath.Join(d, sessionFilename)
	exp := time.Now().Add(time.Hour).Round(time.Second)
	c := &http.Cookie{Name: sessionCookie, Value: "saved-test-session", Expires: exp}
	if err := persistSession(path, "https://cloudphone.example.test", "fixture-1", c, trustSettings{}); err != nil {
		t.Fatal(err)
	}
	s, e := loadSession(path)
	if e != nil || s.Origin != "https://cloudphone.example.test" || s.Device != "fixture-1" || s.Cookie != c.Value || !s.Expires.Equal(exp) {
		t.Fatal("stored identity wrong", e)
	}
	raw, e := os.ReadFile(path)
	if e != nil || bytes.Contains(raw, []byte("password")) {
		t.Fatal("password must never be stored")
	}
	if runtime.GOOS != "windows" {
		info, e := os.Stat(path)
		if e != nil || info.Mode().Perm() != 0600 {
			t.Fatal("session file not owner-only", e)
		}
		if e := os.Chmod(path, 0644); e != nil {
			t.Fatal(e)
		}
		if _, e := loadSession(path); e == nil {
			t.Fatal("accepted broad permissions")
		}
		if e := os.Chmod(path, 0600); e != nil {
			t.Fatal(e)
		}
	}
	if e = removeSession(path); e != nil {
		t.Fatal(e)
	}
	target := filepath.Join(d, "target")
	if e = os.WriteFile(target, []byte("keep"), 0600); e != nil {
		t.Fatal(e)
	}
	if e = os.Symlink(target, path); e != nil {
		t.Skip("no symlinks in this test environment")
	}
	if _, e = loadSession(path); e == nil {
		t.Fatal("followed session symlink")
	}
	if e = persistSession(path, "https://cloudphone.example.test", "", c, trustSettings{}); e == nil {
		t.Fatal("replaced session symlink")
	}
	if e = removeSession(path); e == nil {
		t.Fatal("removed unsafe session symlink")
	}
	v, e := os.ReadFile(target)
	if e != nil || string(v) != "keep" {
		t.Fatal("touched symlink target")
	}
}

func TestSavedLoginReuseStatusDevicesAndLogout(t *testing.T) {
	t.Chdir(t.TempDir())
	t.Setenv("CLOUD_PHONE_PASSWORD", "") // would fail if a saved login isn't reused
	const cookieValue = "app-session-fixture"
	var logoutCalls atomic.Int32
	var loginCalls atomic.Int32
	var handshakes atomic.Int32
	ca := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == loginRoute {
			loginCalls.Add(1)
			w.WriteHeader(500)
			return
		}
		c, e := r.Cookie(sessionCookie)
		if e != nil || c.Value != cookieValue {
			w.WriteHeader(401)
			return
		}
		switch r.URL.Path {
		case relayRoute:
			if r.URL.Query().Get("serial") != "device-1" {
				t.Error("wrong selected device")
				w.WriteHeader(403)
				return
			}
			up := websocket.Upgrader{}
			ws, e := up.Upgrade(w, r, nil)
			if e != nil {
				t.Error(e)
				return
			}
			defer ws.Close()
			handshakes.Add(1)
			_, _, _ = ws.ReadMessage()
		case deviceRoute:
			_ = json.NewEncoder(w).Encode(deviceListing{Success: true, Expires: time.Now().Add(time.Hour).UnixMilli(),
				Devices: []deviceStatus{{Serial: "device-1", Name: "fixture\x1b[0m", Connected: true, Enabled: false}}})
		case logoutRoute:
			logoutCalls.Add(1)
			w.WriteHeader(200)
		default:
			w.WriteHeader(404)
		}
	}))
	defer ca.Close()
	base, _ := parseOrigin(ca.URL)
	_, trust, e := secureTLSAndTrust(base, trustFile(t, ca), "")
	if e != nil {
		t.Fatal(e)
	}
	path, _ := sessionPath()
	e = persistSession(path, base.String(), "device-1", &http.Cookie{Name: sessionCookie, Value: cookieValue, Expires: time.Now().Add(time.Hour)}, trust)
	if e != nil {
		t.Fatal(e)
	}
	var out, errs bytes.Buffer
	if n := run(context.Background(), []string{"auth", "status"}, os.Stdin, &out, &errs); n != 0 || !strings.Contains(out.String(), "Signed in") {
		t.Fatal(n, errs.String())
	}
	out.Reset()
	if n := run(context.Background(), []string{"devices"}, os.Stdin, &out, &errs); n != 0 || strings.Contains(out.String(), "\x1b") || !strings.Contains(out.String(), "enable in Cloud-Phone") {
		t.Fatal(n, errs.String(), out.String())
	}
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	if n := run(ctx, []string{"connect", "--port", "0"}, os.Stdin, stopOnReady{stop}, &errs); n != 0 {
		t.Fatal(n, errs.String())
	}
	if loginCalls.Load() != 0 || handshakes.Load() != 1 || logoutCalls.Load() != 0 {
		t.Fatal("stopping or reusing login performed the wrong server operations")
	}
	if _, e = loadSession(path); e != nil {
		t.Fatal("stopping removed remembered login", e)
	}
	out.Reset()
	if n := run(context.Background(), []string{"auth", "logout"}, os.Stdin, &out, &errs); n != 0 || logoutCalls.Load() != 1 {
		t.Fatal("logout did not revoke", n, errs.String())
	}
	if _, e = os.Lstat(path); !os.IsNotExist(e) {
		t.Fatal("logout did not clear saved login")
	}
	if strings.Contains(out.String()+errs.String(), cookieValue) {
		t.Fatal("secret in command output")
	}
}

type stopOnReady struct{ stop context.CancelFunc }

func (w stopOnReady) Write(b []byte) (int, error) {
	if strings.Contains(string(b), "relay listening") {
		w.stop()
	}
	return len(b), nil
}

func TestSavedCookieIsNotForwardedToRedirectOrChangedCA(t *testing.T) {
	t.Chdir(t.TempDir())
	var leak atomic.Int32
	lure := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		leak.Add(1)
		w.WriteHeader(200)
	}))
	defer lure.Close()
	gate := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, lure.URL+"/lure", http.StatusTemporaryRedirect)
	}))
	defer gate.Close()
	base, _ := parseOrigin(gate.URL)
	caFile := trustFile(t, gate)
	_, trust, e := secureTLSAndTrust(base, caFile, "")
	if e != nil {
		t.Fatal(e)
	}
	path, _ := sessionPath()
	if e = persistSession(path, base.String(), "fixture", &http.Cookie{Name: sessionCookie, Value: "nothing-real", Expires: time.Now().Add(time.Hour)}, trust); e != nil {
		t.Fatal(e)
	}
	var out, errs bytes.Buffer
	if n := run(context.Background(), []string{"devices"}, os.Stdin, &out, &errs); n == 0 || leak.Load() != 0 {
		t.Fatal("followed an HTTP redirect", n)
	}
	caBytes, e := os.ReadFile(caFile)
	if e != nil {
		t.Fatal(e)
	}
	if e := os.WriteFile(caFile, append(caBytes, '\n'), 0600); e != nil {
		t.Fatal(e)
	}
	errs.Reset()
	if n := run(context.Background(), []string{"auth", "status"}, os.Stdin, &out, &errs); n == 0 || !strings.Contains(errs.String(), "trust changed") || leak.Load() != 0 {
		t.Fatal("ignored changed trust", n, errs.String())
	}
}

func TestExpiredServerCookiePromptsAndRenewsRememberedLogin(t *testing.T) {
	t.Chdir(t.TempDir())
	t.Setenv("CLOUD_PHONE_PASSWORD", fakePassword)
	var renewed atomic.Int32
	var rejected atomic.Int32
	var expiry = time.Now().Add(2 * time.Hour).UTC().Round(time.Second)
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == loginRoute {
			renewed.Add(1)
			http.SetCookie(w, &http.Cookie{Name: sessionCookie, Value: "replacement-session", Expires: expiry, Path: "/", Secure: true})
			_, _ = w.Write([]byte(vector))
			return
		}
		if r.URL.Path != relayRoute {
			w.WriteHeader(404)
			return
		}
		c, e := r.Cookie(sessionCookie)
		if e != nil || c.Value != "replacement-session" {
			rejected.Add(1)
			w.WriteHeader(401)
			return
		}
		up := websocket.Upgrader{}
		ws, e := up.Upgrade(w, r, nil)
		if e == nil {
			_, _, _ = ws.ReadMessage()
			_ = ws.Close()
		}
	}))
	defer server.Close()
	base, _ := parseOrigin(server.URL)
	_, trust, e := secureTLSAndTrust(base, trustFile(t, server), "")
	if e != nil {
		t.Fatal(e)
	}
	path, _ := sessionPath()
	if e = persistSession(path, base.String(), "sample-device", &http.Cookie{Name: sessionCookie, Value: "expired-server-session", Expires: time.Now().Add(time.Hour)}, trust); e != nil {
		t.Fatal(e)
	}
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	var output bytes.Buffer
	if n := run(ctx, []string{"connect", "--port", "0"}, os.Stdin, stopOnReady{stop}, &output); n != 0 {
		t.Fatal(n, output.String())
	}
	s, e := loadSession(path)
	if renewed.Load() != 1 || rejected.Load() != 1 || e != nil || s.Cookie != "replacement-session" || !s.Expires.Equal(expiry) {
		t.Fatal("expected exactly one re-login and renewed private file", e, output.String())
	}
	if strings.Contains(output.String(), fakePassword) || strings.Contains(output.String(), s.Cookie) {
		t.Fatal("revealed credentials")
	}
}

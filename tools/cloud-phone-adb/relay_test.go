package main

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

const vector = `{"encrypted":true,"v":1,"payload":"rk7uumoszlqTEFdDbCDcNBUMdK7q1uf9IJGsa3mYtOZM5YLE7hu4b3nOgxKDvPnIsEEApllUsWMsFF60vEhklZspqF06wanxpi1JINOVNyHFvJfnS+0pcRVKielGmSuH"}`
const fakePassword = "test-password-not-real"

func trustFile(t *testing.T, s *httptest.Server) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "loopback-ca.pem")
	b := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: s.Certificate().Raw})
	if err := os.WriteFile(p, b, 0600); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestOfficialLoginEnvelopeGoldenAndTLSGuards(t *testing.T) {
	result, e := openLogin([]byte(vector), fakePassword)
	if e != nil || !result.Success || !result.Authenticated {
		t.Fatal("server fixture incompatible")
	}
	if _, err := openLogin([]byte(vector), "bad"); err == nil {
		t.Fatal("bad password authenticated")
	}
	for _, bad := range []string{"http://server.example", "https://user:pass@server.example", "https://server.example/api", "https://server.example/?", "https://server.example/#"} {
		if _, e := parseOrigin(bad); e == nil {
			t.Fatalf("accepted unsafe origin %q", bad)
		}
	}
	s := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != loginRoute || r.Method != "POST" || r.Header.Get("X-Encrypted-Request") != "1" {
			t.Error("wrong login request")
		}
		var envelope loginEnvelope
		if json.NewDecoder(r.Body).Decode(&envelope) != nil || !envelope.Encrypted || envelope.Version != 1 {
			t.Error("password request was not enveloped")
		}
		http.SetCookie(w, &http.Cookie{Name: sessionCookie, Value: "synthetic-session", Path: "/", Secure: true, HttpOnly: true})
		_, _ = io.WriteString(w, vector)
	}))
	defer s.Close()
	base, _ := parseOrigin(s.URL)
	pin := sha256.Sum256(s.Certificate().Raw)
	config, e := secureTLS(base, trustFile(t, s), hex.EncodeToString(pin[:]))
	if e != nil {
		t.Fatal(e)
	}
	h := &http.Client{Transport: &http.Transport{TLSClientConfig: config}}
	token, e := login(context.Background(), h, base, fakePassword)
	if e != nil || token.Value != "synthetic-session" {
		t.Fatal("scoped cookie missing", e)
	}
	bad, e := secureTLS(base, trustFile(t, s), strings.Repeat("00", 32))
	if e != nil {
		t.Fatal(e)
	}
	if _, e = login(context.Background(), &http.Client{Transport: &http.Transport{TLSClientConfig: bad}}, base, fakePassword); e == nil || !strings.Contains(e.Error(), "TLS") {
		t.Fatal("wrong pin wasn't rejected", e)
	}
	noCA, e := secureTLS(base, "", hex.EncodeToString(pin[:]))
	if e != nil {
		t.Fatal(e)
	}
	if _, e = login(context.Background(), &http.Client{Transport: &http.Transport{TLSClientConfig: noCA}}, base, fakePassword); e == nil {
		t.Fatal("pin replaced normal certificate validation")
	}
}

type wsStream struct {
	w       *websocket.Conn
	current io.Reader
}

func (s *wsStream) Read(buf []byte) (int, error) {
	for {
		if s.current == nil {
			op, r, e := s.w.NextReader()
			if e != nil {
				return 0, e
			}
			if op != websocket.BinaryMessage {
				return 0, fmt.Errorf("wrong frame")
			}
			s.current = r
		}
		n, e := s.current.Read(buf)
		if e == io.EOF {
			s.current = nil
			if n > 0 {
				return n, nil
			}
			continue
		}
		return n, e
	}
}
func readService(r io.Reader) (string, error) {
	var h [4]byte
	if _, e := io.ReadFull(r, h[:]); e != nil {
		return "", e
	}
	n, e := strconv.ParseUint(string(h[:]), 16, 16)
	if e != nil || n > 4096 || n == 0 {
		return "", fmt.Errorf("invalid packet")
	}
	b := make([]byte, int(n))
	_, e = io.ReadFull(r, b)
	return string(b), e
}

func TestNativeADBDevicesAndShellOverFixture(t *testing.T) {
	path := os.Getenv("CLOUD_PHONE_TEST_ADB")
	if path == "" {
		t.Skip("set CLOUD_PHONE_TEST_ADB to a native adb executable")
	}
	if !filepath.IsAbs(path) {
		t.Fatal("fixture executable path must be absolute")
	}
	const serial = "fixture-123"
	var reads atomic.Int32
	s := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		session, e := r.Cookie(sessionCookie)
		if r.URL.Path != relayRoute || r.URL.Query().Get("serial") != serial || e != nil || session.Value != "fixture-cookie" {
			w.WriteHeader(403)
			return
		}
		u := websocket.Upgrader{}
		ws, e := u.Upgrade(w, r, nil)
		if e != nil {
			t.Error(e)
			return
		}
		defer ws.Close()
		ws.SetReadLimit(frameCap)
		input := bufio.NewReader(&wsStream{w: ws})
		send := func(s string) bool { return ws.WriteMessage(websocket.BinaryMessage, []byte(s)) == nil }
		response := func(s string) bool { return send(fmt.Sprintf("OKAY%04x%s", len(s), s)) }
		for {
			req, e := readService(input)
			if e != nil {
				return
			}
			reads.Add(1)
			switch {
			case req == "host:version":
				if !response("0029") {
					return
				}
				return
			case req == "host:devices" || req == "host:devices-l":
				if !response(serial + "\tdevice\n") {
					return
				}
				return
			case strings.HasSuffix(req, ":features") || req == "host:host-features":
				if !response("") {
					return
				}
				return
			case req == "host:transport-any" || req == "host:transport:"+serial:
				if !send("OKAY") {
					return
				}
			case req == "host:tport:any" || req == "host:tport:serial:"+serial:
				if !send("OKAY\x01\x00\x00\x00\x00\x00\x00\x00") {
					return
				}
			case strings.HasPrefix(req, "shell:"):
				if !send("OKAYcloud-phone-adb-fixture\n") {
					return
				}
				return
			default:
				t.Errorf("fixture observed unsupported adb service: %q", req)
				msg := "not supported by fixture"
				_ = send(fmt.Sprintf("FAIL%04x%s", len(msg), msg))
				return
			}
		}
	}))
	defer s.Close()
	base, _ := parseOrigin(s.URL)
	c, e := secureTLS(base, trustFile(t, s), "")
	if e != nil {
		t.Fatal(e)
	}
	relay := newRelayClient(base, serial, &http.Cookie{Name: sessionCookie, Value: "fixture-cookie"}, c)
	local, e := net.Listen("tcp4", "127.0.0.1:0")
	if e != nil {
		t.Fatal(e)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 14*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- serveRelay(ctx, local, relay, io.Discard) }()
	port := strconv.Itoa(local.Addr().(*net.TCPAddr).Port)
	for _, command := range [][]string{{"devices"}, {"shell", "echo", "cloud-phone-adb-fixture"}} {
		args := append([]string{"-H", "127.0.0.1", "-P", port}, command...)
		out, e := exec.CommandContext(ctx, path, args...).CombinedOutput()
		if e != nil {
			t.Fatalf("native %s: %v %s", command[0], e, out)
		}
		word := serial
		if command[0] == "shell" {
			word = "cloud-phone-adb-fixture"
		}
		if !strings.Contains(string(out), word) {
			t.Fatalf("native %s did not receive expected data: %s", command[0], out)
		}
	}
	cancel()
	if e := <-done; e != nil {
		t.Fatal(e)
	}
	if reads.Load() < 2 {
		t.Fatal("fixture not exercised")
	}
}

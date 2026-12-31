package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode"

	"golang.org/x/term"
)

const deviceRoute = "/api/adb-relay/devices"

type deviceStatus struct {
	Serial    string `json:"serial"`
	Name      string `json:"name"`
	Connected bool   `json:"connected"`
	Enabled   bool   `json:"enabled"`
	Expires   int64  `json:"expiresAt"`
}
type deviceListing struct {
	Success bool           `json:"success"`
	Expires int64          `json:"expiresAt"`
	Devices []deviceStatus `json:"devices"`
}

func httpsClient(tlsConfig *tls.Config) (*http.Client, func()) {
	t := &http.Transport{TLSClientConfig: tlsConfig.Clone(), Proxy: nil, ForceAttemptHTTP2: true,
		TLSHandshakeTimeout: 8 * time.Second, ResponseHeaderTimeout: 10 * time.Second, MaxResponseHeaderBytes: 32 << 10,
		DialContext: (&net.Dialer{Timeout: 8 * time.Second}).DialContext}
	return &http.Client{Transport: t, Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}, t.CloseIdleConnections
}
func safeStoredTLS(s savedSession) (*url.URL, *tls.Config, error) {
	base, e := parseOrigin(s.Origin)
	if e != nil {
		return nil, nil, e
	}
	cfg, trust, e := secureTLSAndTrust(base, s.Trust.CAPath, s.Trust.Pin)
	if e != nil {
		return nil, nil, e
	}
	if trust != s.Trust {
		return nil, nil, errors.New("saved TLS trust changed; no saved session was sent. Log in again with the intended CA or pin")
	}
	return base, cfg, nil
}
func listDevices(ctx context.Context, h *http.Client, base *url.URL, c *http.Cookie) (deviceListing, error) {
	var v deviceListing
	r, e := http.NewRequestWithContext(ctx, http.MethodGet, withPath(base, deviceRoute).String(), nil)
	if e != nil {
		return v, errors.New("invalid device list endpoint")
	}
	r.AddCookie(c)
	r.Header.Set("Accept", "application/json")
	res, e := h.Do(r)
	if e != nil {
		return v, safeTransportError("device list", e)
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case 200:
	case 401:
		return v, errSessionExpired
	case 403:
		return v, errors.New("the server did not authorize admin device status")
	case 404:
		return v, errors.New("this server does not expose the ADB device listing; use the Cloud-Phone device page")
	default:
		return v, fmt.Errorf("device listing returned HTTP %d", res.StatusCode)
	}
	body, e := io.ReadAll(io.LimitReader(res.Body, 65537))
	if e != nil || len(body) > 65536 || json.Unmarshal(body, &v) != nil || !v.Success || v.Devices == nil || len(v.Devices) > 1024 {
		return deviceListing{}, errors.New("server did not return a valid device listing")
	}
	return v, nil
}
func doLogin(ctx context.Context, h *http.Client, base *url.URL, in *os.File, errs io.Writer) (*http.Cookie, error) {
	pw, e := adminPassword(in, errs)
	if e != nil {
		return nil, e
	}
	defer clear(pw)
	fmt.Fprintln(errs, "Signing in to Cloud-Phone over HTTPS…")
	return login(ctx, h, base, string(pw))
}
func shortLogout(h *http.Client, base *url.URL, c *http.Cookie) error {
	ctx, stop := context.WithTimeout(context.Background(), 2*time.Second)
	defer stop()
	return logout(ctx, h, base, c)
}
func wantsSave(ctx context.Context, in *os.File, errs io.Writer, explicit, guided bool) bool {
	if explicit {
		return true
	}
	_, env := os.LookupEnv("CLOUD_PHONE_PASSWORD")
	if (!guided && env) || !term.IsTerminal(int(in.Fd())) {
		return false
	}
	value, e := wizardInput(ctx, in, errs)("Remember this login in the current directory? [y/N] ")
	return e == nil && (strings.EqualFold(value, "y") || strings.EqualFold(value, "yes"))
}
func safeTermLabel(value string) string {
	value = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.In(r, unicode.Cf) {
			return -1
		}
		return r
	}, value)
	r := []rune(strings.TrimSpace(value))
	return string(r[:min(48, len(r))])
}
func authCommand(ctx context.Context, args []string, in *os.File, out, errs io.Writer) int {
	failure := func(e error) int { fmt.Fprintln(errs, e.Error()); return 1 }
	if len(args) == 0 || (len(args) == 1 && (args[0] == "--help" || args[0] == "-h" || args[0] == "help")) {
		fmt.Fprintln(out, "Usage: cloud-phone-adb auth {login|status|logout} [OPTIONS]\nLogin can remember a session in the current directory; this is off unless you choose it.")
		return 0
	}
	if args[0] == "login" {
		f := flag.NewFlagSet("auth login", flag.ContinueOnError)
		f.SetOutput(io.Discard)
		origin := f.String("url", "", "Cloud-Phone HTTPS origin")
		ca := f.String("ca-file", "", "private PEM CA")
		pin := f.String("pin-sha256", "", "additional leaf SHA-256 certificate pin")
		save := f.Bool("save-session", false, "remember the current-directory login")
		help := func(w io.Writer) {
			fmt.Fprintln(w, "Usage: cloud-phone-adb auth login --url HTTPS_ORIGIN [--ca-file PATH] [--pin-sha256 HEX] [--save-session]")
		}
		e := f.Parse(args[1:])
		if errors.Is(e, flag.ErrHelp) {
			help(out)
			return 0
		}
		if e != nil || f.NArg() != 0 {
			help(errs)
			return 2
		}
		if *origin == "" && term.IsTerminal(int(in.Fd())) {
			for {
				value, e := wizardInput(ctx, in, errs)("Cloud-Phone HTTPS origin: ")
				if e != nil {
					return failure(errors.New("login canceled"))
				}
				if _, e = parseOrigin(value); e == nil {
					*origin = value
					break
				}
				fmt.Fprintln(errs, "Enter an HTTPS root address.")
			}
		}
		base, e := parseOrigin(*origin)
		if e != nil {
			return failure(e)
		}
		tlsCfg, trust, e := secureTLSAndTrust(base, *ca, *pin)
		if e != nil {
			return failure(e)
		}
		h, done := httpsClient(tlsCfg)
		defer done()
		c, e := doLogin(ctx, h, base, in, errs)
		if e != nil {
			return failure(e)
		}
		keep := false
		defer func() {
			if !keep {
				_ = shortLogout(h, base, c)
			}
		}()
		if wantsSave(ctx, in, errs, *save, false) {
			path, e := sessionPath()
			if e != nil {
				return failure(e)
			}
			device := ""
			if prev, e := loadSession(path); e == nil && prev.Origin == base.String() && prev.Trust == trust {
				device = prev.Device
			}
			if e = persistSession(path, base.String(), device, c, trust); e != nil {
				return failure(e)
			}
			keep = true
			fmt.Fprintf(out, "Signed in to %s. Login saved in %s (current directory).\n", base.Host, sessionFilename)
		} else {
			fmt.Fprintf(out, "Admin login verified for %s. Login not saved.\n", base.Host)
		}
		return 0
	}
	if len(args) != 1 || (args[0] != "status" && args[0] != "logout" && args[0] != "devices") {
		fmt.Fprintln(errs, "Usage: cloud-phone-adb auth {login|status|logout}")
		return 2
	}
	path, e := sessionPath()
	if e != nil {
		return failure(e)
	}
	saved, e := loadSession(path)
	if errors.Is(e, os.ErrNotExist) {
		fmt.Fprintln(out, "No saved login in this directory. Use 'cloud-phone-adb auth login --save-session'.")
		if args[0] == "logout" {
			return 0
		}
		return 1
	}
	if e != nil {
		return failure(e)
	}
	if args[0] == "logout" {
		if e = removeSession(path); e != nil {
			return failure(e)
		}
		if saved.expired() {
			fmt.Fprintln(out, "Expired login cleared from this directory.")
			return 0
		}
		base, cfg, e := safeStoredTLS(saved)
		if e == nil {
			h, done := httpsClient(cfg)
			defer done()
			e = shortLogout(h, base, saved.cookie())
		}
		if e != nil {
			fmt.Fprintln(out, "Local login removed. The server session could not be revoked and may remain valid until it expires.")
			return 1
		}
		fmt.Fprintln(out, "Signed out. Server session revoked and local login removed.")
		return 0
	}
	if saved.expired() {
		return failure(errors.New("saved login has expired; run 'cloud-phone-adb auth login --save-session'"))
	}
	base, cfg, e := safeStoredTLS(saved)
	if e != nil {
		return failure(e)
	}
	h, done := httpsClient(cfg)
	defer done()
	list, e := listDevices(ctx, h, base, saved.cookie())
	if e != nil {
		return failure(e)
	}
	if args[0] == "status" {
		expires := saved.Expires
		if list.Expires > 0 && time.UnixMilli(list.Expires).Before(expires) {
			expires = time.UnixMilli(list.Expires)
		}
		fmt.Fprintf(out, "Signed in to %s. Session expires %s.\n", base.Host, expires.Local().Format("2006-01-02 15:04 MST"))
		return 0
	}
	fmt.Fprintln(out, "SERIAL\tSTATUS\tADB RELAY\tNAME")
	shown := 0
	for _, d := range list.Devices {
		if !validDevice(d.Serial) {
			continue
		}
		state, grant := "offline", "enable in Cloud-Phone"
		if d.Connected {
			state = "connected"
		}
		if d.Enabled && (d.Expires == 0 || d.Expires > time.Now().UnixMilli()) {
			grant = "granted"
			if d.Expires > 0 {
				grant += " until " + time.UnixMilli(d.Expires).Local().Format("15:04 MST")
			}
		}
		fmt.Fprintf(out, "%s\t%s\t%s\t%s\n", d.Serial, state, grant, safeTermLabel(d.Name))
		shown++
	}
	if shown == 0 {
		fmt.Fprintln(out, "No devices returned. Check the Cloud-Phone device page.")
	}
	return 0
}
func loopbackListen(port int) (net.Listener, error) {
	return net.Listen("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
}

package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/gorilla/websocket"
	"golang.org/x/term"
)

func adminPassword(in *os.File, out io.Writer) ([]byte, error) {
	if password, ok := os.LookupEnv("CLOUD_PHONE_PASSWORD"); ok {
		if len(password) == 0 || len(password) > 4096 {
			return nil, errors.New("CLOUD_PHONE_PASSWORD is empty or too long")
		}
		return []byte(password), nil
	}
	if !term.IsTerminal(int(in.Fd())) {
		return nil, errors.New("Use an interactive terminal, or set CLOUD_PHONE_PASSWORD privately")
	}
	fd := int(in.Fd())
	old, e := term.MakeRaw(fd)
	if e != nil {
		return nil, errors.New("cannot hide the password in this terminal")
	}
	defer term.Restore(fd, old)
	terminal := term.NewTerminal(struct {
		io.Reader
		io.Writer
	}{in, out}, "")
	text, e := terminal.ReadPassword("Cloud-Phone admin password: ")
	password := []byte(text)
	if e != nil || len(password) == 0 || len(password) > 4096 {
		clear(password)
		return nil, errors.New("password entry canceled or invalid")
	}
	return password, nil
}
func pickAuthorized(ctx context.Context, list deviceListing, in *os.File, out io.Writer) (string, error) {
	if !term.IsTerminal(int(in.Fd())) {
		return "", errors.New("select a device with --device; see 'cloud-phone-adb devices' or the Cloud-Phone device page")
	}
	var eligible []deviceStatus
	for _, d := range list.Devices {
		if validDevice(d.Serial) && d.Connected && d.Enabled && (d.Expires == 0 || d.Expires > time.Now().UnixMilli()) {
			eligible = append(eligible, d)
		}
	}
	if len(eligible) == 0 {
		return "", errors.New("no connected device has an active ADB relay grant; enable one in Cloud-Phone")
	}
	fmt.Fprintln(out, "Choose one connected device with a temporary ADB grant:")
	for i, d := range eligible {
		fmt.Fprintf(out, "  %d. %s  %s\n", i+1, d.Serial, safeTermLabel(d.Name))
	}
	input := wizardInput(ctx, in, out)
	for {
		v, e := input("Device number [Enter cancels]: ")
		if e != nil || v == "" {
			return "", errors.New("device selection canceled")
		}
		i, e := strconv.Atoi(v)
		if e == nil && i >= 1 && i <= len(eligible) {
			return eligible[i-1].Serial, nil
		}
		fmt.Fprintln(out, "Enter one of the numbers above.")
	}
}
func run(ctx context.Context, args []string, in *os.File, out, errs io.Writer) int {
	interactive := in != nil && term.IsTerminal(int(in.Fd()))
	guided := len(args) == 0 && interactive
	if guided {
		var e error
		input := wizardInput(ctx, in, errs)
		path, e := sessionPath()
		if e != nil {
			fmt.Fprintln(errs, e.Error())
			return 1
		}
		saved, e := loadSession(path)
		if e == nil {
			// Approval to keep a login is scoped to this normalized origin.
			answer, problem := input("Use the saved Cloud-Phone login at " + saved.Origin + "? [Y/n] ")
			if problem != nil {
				fmt.Fprintln(errs, "Setup canceled.")
				return 1
			}
			if answer == "" || strings.EqualFold(answer, "y") || strings.EqualFold(answer, "yes") {
				args = []string{"connect", "--url", saved.Origin}
				if saved.Device != "" {
					args = append(args, "--device", saved.Device)
				}
			} else {
				args, e = wizardArgs(input, errs)
				args = append(args, "--fresh-login")
			}
		} else if errors.Is(e, os.ErrNotExist) {
			args, e = wizardArgs(input, errs)
		}
		if e != nil {
			fmt.Fprintln(errs, "Setup ended without creating a connection.")
			return 1
		}
	}
	if len(args) == 1 && (args[0] == "--help" || args[0] == "-h" || args[0] == "help") {
		printHelp(out, false)
		return 0
	}
	if len(args) == 2 && args[0] == "help" && args[1] == "connect" {
		printHelp(out, true)
		return 0
	}
	if len(args) > 0 && args[0] == "auth" {
		return authCommand(ctx, args[1:], in, out, errs)
	}
	if len(args) == 1 && args[0] == "devices" {
		return authCommand(ctx, args, in, out, errs)
	}
	if len(args) == 2 && args[0] == "devices" && (args[1] == "-h" || args[1] == "--help") {
		fmt.Fprintln(out, "Usage: cloud-phone-adb devices\nList connected devices and temporary ADB grants using this directory’s saved login.")
		return 0
	}
	if len(args) == 0 || args[0] != "connect" {
		printHelp(errs, false)
		return 2
	}
	return connectCommand(ctx, args[1:], in, out, errs, guided, interactive)
}
func connectCommand(ctx context.Context, args []string, in *os.File, out, errs io.Writer, guided, interactive bool) int {
	f := flag.NewFlagSet("connect", flag.ContinueOnError)
	f.SetOutput(io.Discard)
	origin := f.String("url", "", "Cloud-Phone HTTPS origin")
	device := f.String("device", "", "exact Cloud-Phone device serial")
	port := f.Int("port", 15037, "local loopback port")
	ca := f.String("ca-file", "", "PEM trust anchors")
	pin := f.String("pin-sha256", "", "additional leaf certificate SHA-256")
	save := f.Bool("save-session", false, "remember this login")
	fresh := f.Bool("fresh-login", false, "do not read the saved login")
	if e := f.Parse(args); errors.Is(e, flag.ErrHelp) {
		printHelp(out, true)
		return 0
	} else if e != nil || f.NArg() != 0 || *port < 0 || *port > 65535 || (*device != "" && !validDevice(*device)) {
		printHelp(errs, true)
		return 2
	}
	fail := func(e error) int { fmt.Fprintln(errs, e.Error()); return 1 }
	path, e := sessionPath()
	if e != nil {
		return fail(e)
	}
	var previous savedSession
	if !*fresh {
		previous, e = loadSession(path)
		if !errors.Is(e, os.ErrNotExist) && e != nil {
			return fail(e)
		}
	}
	if *origin == "" {
		*origin = previous.Origin
	}
	base, e := parseOrigin(*origin)
	if e != nil {
		return fail(e)
	}
	sameOrigin := previous.Version != 0 && previous.Origin == base.String()
	tlsCfg, trust, e := secureTLSAndTrust(base, *ca, *pin)
	if e != nil {
		return fail(e)
	}
	if sameOrigin && *ca == "" && *pin == "" {
		_, tlsCfg, e = safeStoredTLS(previous)
		if e != nil {
			return fail(e)
		}
		trust = previous.Trust
	}
	sameScope := sameOrigin && previous.Trust == trust
	if *device == "" && sameScope && previous.Device != "" {
		*device = previous.Device
	}
	if *device == "" && !interactive {
		return fail(errors.New("--device is required without a saved device or interactive terminal"))
	}
	ln, e := loopbackListen(*port)
	if e != nil {
		return fail(errors.New("cannot bind local loopback port; try --port 0 or an unused port"))
	}
	defer ln.Close()
	h, done := httpsClient(tlsCfg)
	defer done()
	keep := false
	reused := sameScope && !previous.expired()
	var cookie *http.Cookie
	if reused {
		cookie = previous.cookie()
		keep = true
		fmt.Fprintln(errs, "Checking the saved Cloud-Phone login…")
	}
	if !reused && sameScope {
		fmt.Fprintln(errs, "Saved login expired. Sign in again to renew it.")
	}
	defer func() {
		if cookie != nil && !keep {
			_ = shortLogout(h, base, cookie)
		}
	}()
	var relay relayClient
	for {
		if cookie == nil {
			cookie, e = doLogin(ctx, h, base, in, errs)
			if e != nil {
				return fail(e)
			}
		}
		if *device == "" {
			list, listErr := listDevices(ctx, h, base, cookie)
			if errors.Is(listErr, errSessionExpired) && reused {
				reused, keep, cookie = false, false, nil
				fmt.Fprintln(errs, "Saved login is no longer valid; sign in again.")
				continue
			}
			if listErr != nil {
				return fail(listErr)
			}
			*device, e = pickAuthorized(ctx, list, in, errs)
			if e != nil {
				return fail(e)
			}
		}
		relay = newRelayClient(base, *device, cookie, tlsCfg)
		fmt.Fprintln(errs, "Checking the selected device’s temporary ADB grant…")
		probe, probeErr := relay.dial(ctx)
		if errors.Is(probeErr, errSessionExpired) && reused {
			reused, keep, cookie = false, false, nil
			fmt.Fprintln(errs, "Saved login is no longer valid; sign in again.")
			continue
		}
		if probeErr != nil {
			return fail(probeErr)
		}
		closeWire(probe, websocket.CloseNormalClosure)
		break
	}
	remember := *save
	if !reused && (sameScope || wantsSave(ctx, in, errs, *save, guided)) {
		remember = true
	}
	if remember {
		if e = persistSession(path, base.String(), *device, cookie, trust); e != nil {
			return fail(e)
		}
		keep = true
		fmt.Fprintf(errs, "Login saved in %s (current directory).\n", sessionFilename)
	}
	localPort := ln.Addr().(*net.TCPAddr).Port
	fmt.Fprintf(out, "Cloud-Phone ADB relay listening on 127.0.0.1:%d (device %s). Stop with Ctrl+C.\n", localPort, *device)
	fmt.Fprintf(out, "adb -H 127.0.0.1 -P %d devices\nadb -H 127.0.0.1 -P %d shell\n", localPort, localPort)
	if e = serveRelay(ctx, ln, relay, errs); e != nil {
		return fail(e)
	}
	fmt.Fprintln(errs, "Local ADB relay stopped.")
	return 0
}
func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	code := run(ctx, os.Args[1:], os.Stdin, os.Stdout, os.Stderr)
	stop()
	os.Exit(code)
}

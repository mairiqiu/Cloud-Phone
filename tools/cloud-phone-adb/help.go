package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
)

func printHelp(w io.Writer, detailed bool) {
	fmt.Fprintln(w, "Usage: cloud-phone-adb connect [OPTIONS]")
	fmt.Fprintln(w, "")
	fmt.Fprintln(w, "Connect one authorized Cloud-Phone device to this computer's adb over HTTPS.")
	fmt.Fprintln(w, "Run without arguments in an interactive terminal to start guided setup.")
	fmt.Fprintln(w, "")
	fmt.Fprintln(w, "Commands:")
	fmt.Fprintln(w, "  connect                  Sign in and start the local ADB relay")
	fmt.Fprintln(w, "  auth {login|status|logout}  Manage this directory’s optional saved login\n  devices                  List devices and current grants\n  help                     Show this help")
	fmt.Fprintln(w, "")
	fmt.Fprintln(w, "Example:")
	fmt.Fprintln(w, "  cloud-phone-adb connect --url https://cloudphone.example.net --device SERIAL")
	fmt.Fprintln(w, "  adb -H 127.0.0.1 -P 15037 devices")
	fmt.Fprintln(w, "  adb -H 127.0.0.1 -P 15037 shell")
	if !detailed {
		fmt.Fprintln(w, "\nRun 'cloud-phone-adb connect --help' for connection options.")
		return
	}
	fmt.Fprintln(w, "")
	fmt.Fprintln(w, "Options:")
	fmt.Fprintln(w, "  --url HTTPS_ORIGIN       Existing Cloud-Phone HTTPS origin (required)")
	fmt.Fprintln(w, "  --device SERIAL          Exact device serial shown in Cloud-Phone (required)")
	fmt.Fprintln(w, "  --port PORT              Local loopback port; 0 chooses one (default 15037)")
	fmt.Fprintln(w, "  --ca-file PATH           Trust the PEM CA(s) in this file instead of system roots")
	fmt.Fprintln(w, "  --pin-sha256 HEX         Check the leaf certificate fingerprint as well as its trust chain")
	fmt.Fprintln(w, "  --save-session           Remember this login in the current working directory\n  --fresh-login            Do not read a saved login for this connection\n  -h, --help               Show connection help")
	fmt.Fprintln(w, "")
	fmt.Fprintln(w, "Enable the temporary ADB relay grant for this device in Cloud-Phone first.")
	fmt.Fprintln(w, "The password is prompted without echo (or injected with CLOUD_PHONE_PASSWORD).")
	fmt.Fprintln(w, "Stop with Ctrl+C. Exit codes: 0 success/normal stop, 1 connection error, 2 invalid usage.")
}

func wizardInput(ctx context.Context, in io.Reader, out io.Writer) func(string) (string, error) {
	return func(prompt string) (string, error) {
		fmt.Fprint(out, prompt)
		type reply struct {
			text string
			err  error
		}
		done := make(chan reply, 1)
		go func() { text, err := readWizardLine(in); done <- reply{text, err} }()
		select {
		case r := <-done:
			return r.text, r.err
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}
}

func readWizardLine(in io.Reader) (string, error) {
	// Avoid reading ahead into a password pasted at the following prompt.
	var b []byte
	var ch [1]byte
	for {
		n, e := in.Read(ch[:])
		if n == 1 {
			if ch[0] == '\n' {
				break
			}
			if len(b) < 4097 {
				b = append(b, ch[0])
			}
		}
		if e != nil {
			return "", e
		}
	}
	if len(b) > 4096 {
		return "", errors.New("input too long")
	}
	return strings.TrimSpace(string(b)), nil
}

func wizardArgs(input func(string) (string, error), out io.Writer) ([]string, error) {
	fmt.Fprintln(out, "Cloud-Phone ADB setup")
	fmt.Fprintln(out, "Enable this device's temporary ADB relay grant in Cloud-Phone first. Ctrl+C cancels.")
	var origin, serial, port string
	for {
		value, err := input("Cloud-Phone HTTPS origin: ")
		if err != nil {
			return nil, err
		}
		if _, err := parseOrigin(value); err == nil {
			origin = value
			break
		}
		fmt.Fprintln(out, "Enter an HTTPS root address, e.g. https://cloudphone.example.net.")
	}
	for {
		value, err := input("Device serial [Enter to list currently authorized devices]: ")
		if err != nil {
			return nil, err
		}
		if value == "" || validDevice(value) {
			serial = value
			break
		}
		fmt.Fprintln(out, "Enter the exact serial for one device.")
	}
	for {
		value, err := input("Local port [15037, 0=automatic]: ")
		if err != nil {
			return nil, err
		}
		if value == "" {
			port = "15037"
			break
		}
		if n, err := strconv.Atoi(value); err == nil && n >= 0 && n <= 65535 {
			port = value
			break
		}
		fmt.Fprintln(out, "Enter a port from 0 through 65535.")
	}
	return []string{"connect", "--url", origin, "--device", serial, "--port", port}, nil
}

package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"reflect"
	"strings"
	"testing"
)

func TestWizardAndCLIHelp(t *testing.T) {
	in := strings.NewReader("not-https\nhttps://cloudphone.example.net\ninvalid serial\nserial-1\n65536\n\n")
	var out bytes.Buffer
	args, err := wizardArgs(wizardInput(context.Background(), in, &out), &out)
	if err != nil || !reflect.DeepEqual(args, []string{"connect", "--url", "https://cloudphone.example.net", "--device", "serial-1", "--port", "15037"}) {
		t.Fatal(args, err, out.String())
	}
	for _, want := range []string{"HTTPS root", "exact serial", "65535"} {
		if !strings.Contains(out.String(), want) {
			t.Fatalf("missing prompt guidance %q", want)
		}
	}
	out.Reset()
	if n := run(context.Background(), []string{"connect", "--help"}, nil, &out, io.Discard); n != 0 || !strings.Contains(out.String(), "--pin-sha256") || !strings.Contains(out.String(), "adb -H 127.0.0.1") {
		t.Fatal(n, out.String())
	}
	ctx, cancel := context.WithCancel(context.Background())
	r, w := io.Pipe()
	defer r.Close()
	defer w.Close()
	cancel()
	if _, err := wizardInput(ctx, r, io.Discard)("cancel"); !errors.Is(err, context.Canceled) {
		t.Fatal("wizard ignored stop signal", err)
	}
}

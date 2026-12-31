package main

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

var errSessionExpired = errors.New("Cloud-Phone admin session expired")

const (
	relayRoute          = "/api/adb-relay/ws"
	frameCap            = 64 << 10
	maxLocalConnections = 4
	ioTimeout           = 15 * time.Second
)

type relayClient struct {
	url     string
	headers http.Header
	dialer  websocket.Dialer
}

func newRelayClient(origin *url.URL, device string, cookie *http.Cookie, tlsConfig *tls.Config) relayClient {
	u := withPath(origin, relayRoute)
	u.Scheme = "wss"
	u.RawQuery = url.Values{"serial": {device}}.Encode()
	req := &http.Request{Header: make(http.Header)}
	req.AddCookie(cookie)
	req.Header.Set("Origin", origin.String())
	wsTLS := tlsConfig.Clone()
	wsTLS.NextProtos = []string{"http/1.1"}
	return relayClient{u.String(), req.Header, websocket.Dialer{
		TLSClientConfig: wsTLS, HandshakeTimeout: 10 * time.Second,
		ReadBufferSize: 16 << 10, WriteBufferSize: 16 << 10, EnableCompression: false,
	}}
}

func (c relayClient) dial(ctx context.Context) (*websocket.Conn, error) {
	ws, res, err := c.dialer.DialContext(ctx, c.url, c.headers)
	if err == nil {
		return ws, nil
	}
	if res != nil {
		defer res.Body.Close()
		switch res.StatusCode {
		case 401:
			return nil, errSessionExpired
		case 403:
			return nil, errors.New("ADB relay is not authorized for this device; enable the temporary grant in Cloud-Phone")
		case 404:
			return nil, errors.New("ADB relay route or device not found; check the server version and selected device")
		case 409, 423:
			return nil, errors.New("ADB relay is not ready for this device; check device status and its temporary grant")
		case 429:
			return nil, errors.New("ADB relay connection limit reached; close unused ADB clients")
		}
		return nil, fmt.Errorf("ADB relay handshake returned HTTP %d; verify the existing HTTPS reverse proxy supports WebSocket upgrades", res.StatusCode)
	}
	return nil, safeTransportError("ADB relay", err)
}

func closeWire(ws *websocket.Conn, code int) {
	_ = ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, ""), time.Now().Add(time.Second))
	_ = ws.Close()
}

func forwardADB(ctx context.Context, local net.Conn, ws *websocket.Conn) {
	ws.SetReadLimit(frameCap)
	_ = ws.SetReadDeadline(time.Now().Add(50 * time.Second))
	ws.SetPongHandler(func(string) error { return ws.SetReadDeadline(time.Now().Add(50 * time.Second)) })
	replies := make(chan int, 2)
	go func() {
		buf := make([]byte, 32<<10)
		for {
			n, err := local.Read(buf)
			if n > 0 {
				_ = ws.SetWriteDeadline(time.Now().Add(ioTimeout))
				if ws.WriteMessage(websocket.BinaryMessage, buf[:n]) != nil {
					replies <- websocket.CloseGoingAway
					return
				}
			}
			if err != nil {
				replies <- websocket.CloseNormalClosure
				return
			}
		}
	}()
	go func() {
		buf := make([]byte, 32<<10)
		for {
			kind, r, err := ws.NextReader()
			if err != nil {
				replies <- websocket.CloseNormalClosure
				return
			}
			if kind != websocket.BinaryMessage {
				replies <- websocket.CloseUnsupportedData
				return
			}
			_ = ws.SetReadDeadline(time.Now().Add(50 * time.Second))
			_ = local.SetWriteDeadline(time.Now().Add(ioTimeout))
			if _, err = io.CopyBuffer(local, r, buf); err != nil {
				replies <- websocket.CloseGoingAway
				return
			}
		}
	}()
	timer := time.NewTicker(15 * time.Second)
	defer timer.Stop()
	code := websocket.CloseGoingAway
	waited := 0
loop:
	for {
		select {
		case <-ctx.Done():
			break loop
		case code = <-replies:
			waited++
			break loop
		case <-timer.C:
			if ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(ioTimeout)) != nil {
				break loop
			}
		}
	}
	_ = local.Close()
	closeWire(ws, code)
	for waited < 2 {
		<-replies
		waited++
	}
}

func serveRelay(ctx context.Context, ln net.Listener, relay relayClient, log io.Writer) error {
	var jobs sync.WaitGroup
	var mu sync.Mutex
	writeLog := func(s string) { mu.Lock(); defer mu.Unlock(); fmt.Fprintln(log, s) }
	ctx, cancel := context.WithCancel(ctx)
	defer func() { cancel(); _ = ln.Close(); jobs.Wait() }()
	stop := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			_ = ln.Close()
		case <-stop:
		}
	}()
	defer close(stop)
	seats := make(chan struct{}, maxLocalConnections)
	for {
		local, e := ln.Accept()
		if e != nil {
			if ctx.Err() != nil {
				return nil
			}
			return errors.New("local ADB listener stopped unexpectedly")
		}
		select {
		case seats <- struct{}{}:
		default:
			_ = local.Close()
			continue
		}
		jobs.Add(1)
		go func() {
			defer func() { _ = local.Close(); <-seats; jobs.Done() }()
			ws, e := relay.dial(ctx)
			if e != nil {
				if ctx.Err() == nil {
					writeLog(e.Error())
				}
				return
			}
			forwardADB(ctx, local, ws)
		}()
	}
}

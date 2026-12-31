package main

import (
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"errors"
	"io"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

func parseOrigin(origin string) (*url.URL, error) {
	u, e := url.Parse(origin)
	if e != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.Opaque != "" ||
		(u.Path != "" && u.Path != "/") || u.RawPath != "" || u.ForceQuery || u.RawQuery != "" ||
		strings.Contains(origin, "#") || strings.Contains(u.Host, "%") {
		return nil, errors.New("--url must be a Cloud-Phone HTTPS origin, not a path or URL with credentials")
	}
	if strings.HasSuffix(u.Host, ":") {
		return nil, errors.New("invalid HTTPS port")
	}
	if p := u.Port(); p != "" {
		n, err := strconv.Atoi(p)
		if err != nil || n < 1 || n > 65535 {
			return nil, errors.New("invalid HTTPS port")
		}
	}
	host := strings.ToLower(u.Hostname())
	p := u.Port()
	if p != "" {
		i, _ := strconv.Atoi(p)
		p = strconv.Itoa(i)
	}
	if p != "" && p != "443" {
		u.Host = net.JoinHostPort(host, p)
	} else if strings.Contains(host, ":") {
		u.Host = "[" + host + "]"
	} else {
		u.Host = host
	}
	u.Path = ""
	return u, nil
}

func validDevice(s string) bool {
	if len(s) < 1 || len(s) > 160 || strings.HasPrefix(s, "-") {
		return false
	}
	for _, c := range s {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.ContainsRune(":.-_[]%", c)) {
			return false
		}
	}
	return true
}

func secureTLS(base *url.URL, caPath, pinHex string) (*tls.Config, error) {
	c, _, e := secureTLSAndTrust(base, caPath, pinHex)
	return c, e
}
func secureTLSAndTrust(base *url.URL, caPath, pinHex string) (*tls.Config, trustSettings, error) {
	var trust trustSettings
	c := &tls.Config{MinVersion: tls.VersionTLS12, ServerName: base.Hostname()}
	if caPath != "" {
		abs, err := filepath.Abs(caPath)
		if err != nil {
			return nil, trust, errors.New("could not resolve --ca-file")
		}
		f, err := os.Open(abs)
		if err != nil {
			return nil, trust, errors.New("could not read --ca-file")
		}
		defer f.Close()
		inf, err := f.Stat()
		if err != nil || !inf.Mode().IsRegular() || inf.Size() > 1<<20 {
			return nil, trust, errors.New("--ca-file must be a PEM file up to 1 MiB")
		}
		raw, err := io.ReadAll(io.LimitReader(f, (1<<20)+1))
		if err != nil || len(raw) > 1<<20 {
			return nil, trust, errors.New("could not read a valid --ca-file")
		}
		roots := x509.NewCertPool()
		if !roots.AppendCertsFromPEM(raw) {
			return nil, trust, errors.New("--ca-file contains no readable certificates")
		}
		c.RootCAs = roots
		digest := sha256.Sum256(raw)
		trust.CAPath, trust.CAHash = abs, hex.EncodeToString(digest[:])
	}
	if pinHex != "" {
		pin, err := hex.DecodeString(strings.ReplaceAll(pinHex, ":", ""))
		if err != nil || len(pin) != 32 {
			return nil, trust, errors.New("--pin-sha256 requires a 64-digit SHA-256 leaf certificate fingerprint")
		}
		trust.Pin = hex.EncodeToString(pin)
		// Pinning is additive: Go still verifies the normal chain and hostname.
		c.VerifyConnection = func(state tls.ConnectionState) error {
			if len(state.PeerCertificates) == 0 {
				return errors.New("leaf certificate missing")
			}
			actual := sha256.Sum256(state.PeerCertificates[0].Raw)
			if subtle.ConstantTimeCompare(actual[:], pin) != 1 {
				return errors.New("leaf certificate pin mismatch")
			}
			return nil
		}
	}
	return c, trust, nil
}

func safeTransportError(operation string, err error) error {
	var certErr *tls.CertificateVerificationError
	var ne net.Error
	if errors.As(err, &certErr) || strings.Contains(err.Error(), "pin mismatch") {
		return errors.New(operation + " failed TLS verification; check the hostname, CA and certificate fingerprint")
	}
	if errors.As(err, &ne) && ne.Timeout() {
		return errors.New(operation + " timed out; check Cloud-Phone connectivity")
	}
	return errors.New(operation + " failed; check the configured HTTPS endpoint and reverse proxy")
}

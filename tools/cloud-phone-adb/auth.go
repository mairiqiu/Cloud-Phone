package main

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"
)

const (
	sessionCookie = "cloud_phone_session"
	loginRoute    = "/api/auth/login"
	logoutRoute   = "/api/auth/logout"
	maxLoginBody  = 64 << 10
)

type loginEnvelope struct {
	Encrypted bool   `json:"encrypted"`
	Version   int    `json:"v"`
	Payload   string `json:"payload"`
}
type loginResponse struct {
	Success                bool `json:"success"`
	Authenticated          bool `json:"authenticated"`
	RequiresPasswordChange bool `json:"requiresPasswordChange"`
}

func envelopeCipher(password, purpose string) (cipher.AEAD, error) {
	// Existing Cloud-Phone envelope codec; TLS is still required. The
	// bootstrap wire key is public and provides no transport confidentiality.
	key, err := pbkdf2.Key(sha256.New, password, []byte("cloud-phone:"+purpose), 100000, 32)
	if err != nil {
		return nil, err
	}
	defer clear(key)
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

func sealLogin(password string) ([]byte, error) {
	aead, err := envelopeCipher("cloud-phone", "login-request-wire-v1")
	if err != nil {
		return nil, err
	}
	plain, err := json.Marshal(struct {
		Password string `json:"password"`
	}{password})
	if err != nil {
		return nil, err
	}
	defer clear(plain)
	iv := make([]byte, aead.NonceSize())
	if _, err = rand.Read(iv); err != nil {
		return nil, err
	}
	sealed := aead.Seal(nil, iv, plain, nil)
	end := len(sealed) - aead.Overhead()
	raw := append(iv, sealed[end:]...)
	raw = append(raw, sealed[:end]...)
	return json.Marshal(loginEnvelope{true, 1, base64.StdEncoding.EncodeToString(raw)})
}

func openLogin(body []byte, password string) (loginResponse, error) {
	var out loginResponse
	var envelope loginEnvelope
	if json.Unmarshal(body, &envelope) != nil || !envelope.Encrypted || envelope.Version != 1 {
		return out, errors.New("invalid login envelope")
	}
	aead, err := envelopeCipher(password, "login-response-v1")
	if err != nil {
		return out, err
	}
	raw, err := base64.StdEncoding.Strict().DecodeString(envelope.Payload)
	cut := aead.NonceSize() + aead.Overhead()
	if err != nil || len(raw) <= cut {
		return out, errors.New("invalid login payload")
	}
	ct := append([]byte(nil), raw[cut:]...)
	ct = append(ct, raw[aead.NonceSize():cut]...)
	plain, err := aead.Open(nil, raw[:aead.NonceSize()], ct, nil)
	if err != nil {
		return out, err
	}
	defer clear(plain)
	err = json.Unmarshal(plain, &out)
	return out, err
}

func withPath(base *url.URL, path string) *url.URL {
	u := *base
	u.Path = path
	return &u
}

func login(ctx context.Context, client *http.Client, base *url.URL, password string) (*http.Cookie, error) {
	raw, err := sealLogin(password)
	if err != nil {
		return nil, errors.New("could not protect login request")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, withPath(base, loginRoute).String(), bytes.NewReader(raw))
	if err != nil {
		return nil, errors.New("invalid login address")
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Encrypted-Request", "1")
	response, err := client.Do(req)
	if err != nil {
		return nil, safeTransportError("HTTPS login", err)
	}
	defer response.Body.Close()
	switch response.StatusCode {
	case http.StatusOK:
	case http.StatusUnauthorized, http.StatusForbidden:
		return nil, errors.New("Cloud-Phone login rejected: check the admin password or access policy")
	case http.StatusTooManyRequests:
		return nil, errors.New("Cloud-Phone login is temporarily rate-limited; wait before retrying")
	default:
		return nil, fmt.Errorf("unexpected login HTTP %d; check the Cloud-Phone HTTPS origin", response.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, maxLoginBody+1))
	if err != nil || len(body) > maxLoginBody {
		return nil, errors.New("invalid login response size")
	}
	result, err := openLogin(body, password)
	if err != nil {
		return nil, errors.New("Cloud-Phone login response verification failed")
	}
	if result.RequiresPasswordChange {
		return nil, errors.New("change the initial admin password in Cloud-Phone before using ADB relay")
	}
	if !result.Success || !result.Authenticated {
		return nil, errors.New("Cloud-Phone did not grant an admin session")
	}
	var session *http.Cookie
	for _, cookie := range response.Cookies() {
		if cookie.Name != sessionCookie {
			continue
		}
		if session != nil || cookie.MaxAge < 0 || !validSessionCookie(cookie.Value) {
			return nil, errors.New("invalid Cloud-Phone session cookie")
		}
		expires := cookie.Expires
		if cookie.MaxAge > 0 && cookie.MaxAge < 315360000 {
			fromAge := time.Now().Add(time.Duration(cookie.MaxAge) * time.Second)
			if expires.IsZero() || fromAge.Before(expires) {
				expires = fromAge
			}
		}
		session = &http.Cookie{Name: sessionCookie, Value: cookie.Value, Expires: expires}

	}
	if session == nil {
		return nil, errors.New("Cloud-Phone returned no admin session cookie")
	}
	return session, nil
}

func logout(ctx context.Context, client *http.Client, base *url.URL, cookie *http.Cookie) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, withPath(base, logoutRoute).String(), nil)
	if err != nil {
		return errors.New("invalid logout endpoint")
	}
	req.AddCookie(cookie)
	res, err := client.Do(req)
	if err != nil {
		return safeTransportError("HTTPS logout", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK && res.StatusCode != http.StatusUnauthorized {
		return fmt.Errorf("unexpected logout HTTP %d", res.StatusCode)
	}
	return nil
}

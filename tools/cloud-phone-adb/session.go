package main

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const sessionFilename = ".cloud-phone-adb-session.json"

type trustSettings struct {
	CAPath string `json:"caFile,omitempty"`
	CAHash string `json:"caSha256,omitempty"`
	Pin    string `json:"leafPinSha256,omitempty"`
}

type savedSession struct {
	Version int           `json:"version"`
	Origin  string        `json:"origin"`
	Device  string        `json:"device,omitempty"`
	Cookie  string        `json:"sessionCookie"`
	Expires time.Time     `json:"expiresAt"`
	Trust   trustSettings `json:"tls"`
}

func sessionPath() (string, error) {
	p, err := os.Getwd()
	if err != nil {
		return "", errors.New("cannot identify the current working directory")
	}
	return filepath.Join(p, sessionFilename), nil
}
func loadSession(path string) (savedSession, error) {
	var s savedSession
	f, err := openPrivateSession(path)
	if errors.Is(err, os.ErrNotExist) {
		return s, os.ErrNotExist
	}
	if err != nil {
		return s, errors.New("saved login file is not a private regular file in the current directory; use --fresh-login to skip it")
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, 16385))
	if err != nil || len(data) > 16384 {
		return s, errors.New("saved login file is unreadable")
	}
	defer clear(data)
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if d.Decode(&s) != nil || d.Decode(new(any)) != io.EOF || s.Version != 1 || s.Expires.IsZero() ||
		!validSessionCookie(s.Cookie) || (s.Device != "" && !validDevice(s.Device)) {
		return savedSession{}, errors.New("saved login file has an invalid format; use --fresh-login to skip it")
	}
	u, err := parseOrigin(s.Origin)
	if err != nil || u.String() != s.Origin {
		return savedSession{}, errors.New("saved login has an invalid HTTPS origin")
	}
	if s.Trust.CAPath != "" {
		if !filepath.IsAbs(s.Trust.CAPath) || len(s.Trust.CAHash) != 64 {
			return savedSession{}, errors.New("saved custom CA identity is invalid")
		}
		if _, e := hex.DecodeString(s.Trust.CAHash); e != nil {
			return savedSession{}, errors.New("saved custom CA hash is invalid")
		}
	} else if s.Trust.CAHash != "" {
		return savedSession{}, errors.New("saved custom CA identity is invalid")
	}
	return s, nil
}
func validSessionCookie(v string) bool {
	c := http.Cookie{Name: sessionCookie, Value: v}
	return len(v) > 0 && len(v) <= 512 && c.Valid() == nil && !strings.ContainsAny(v, ";,\r\n\t ")
}
func (s savedSession) expired() bool { return !s.Expires.After(time.Now()) }
func (s savedSession) cookie() *http.Cookie {
	return &http.Cookie{Name: sessionCookie, Value: s.Cookie, Expires: s.Expires}
}
func persistSession(path, origin, device string, c *http.Cookie, trust trustSettings) error {
	if c.Expires.IsZero() || !c.Expires.After(time.Now()) {
		return errors.New("server did not provide a usable session expiry; login will not be saved")
	}
	if err := safeSessionDestination(path); err != nil {
		return err
	}
	var suffix [12]byte
	if _, err := rand.Read(suffix[:]); err != nil {
		return errors.New("cannot create a private session file")
	}
	tmp := filepath.Join(filepath.Dir(path), sessionFilename+".tmp-"+hex.EncodeToString(suffix[:]))
	f, err := createPrivateSession(tmp)
	if err != nil {
		return errors.New("cannot securely write a saved login in the current directory")
	}
	defer os.Remove(tmp)
	defer f.Close()
	payload, err := json.Marshal(savedSession{Version: 1, Origin: origin, Device: device, Cookie: c.Value, Expires: c.Expires, Trust: trust})
	if err != nil {
		return errors.New("cannot encode the saved login")
	}
	defer clear(payload)
	_, err = f.Write(append(payload, '\n'))
	if err != nil || f.Sync() != nil || f.Close() != nil {
		return errors.New("cannot finish writing the saved login")
	}
	if err = safeSessionDestination(path); err != nil {
		return err
	}
	if err = os.Rename(tmp, path); err != nil {
		return errors.New("cannot atomically place the saved login in the current directory")
	}
	return nil
}
func safeSessionDestination(path string) error {
	f, e := openPrivateSession(path)
	if errors.Is(e, os.ErrNotExist) {
		return nil
	}
	if e != nil {
		return errors.New("refusing to replace or remove an unsafe saved login file")
	}
	return f.Close()
}
func removeSession(path string) error {
	if err := safeSessionDestination(path); err != nil {
		return err
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return errors.New("cannot remove the saved login")
	}
	return nil
}

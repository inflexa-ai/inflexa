package main

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
)

const testToken = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

// routes builds the mux of the server over a fresh table, with the test token.
func routes(t *testing.T) http.Handler {
	t.Helper()
	table := newExecTable()
	exe := newExecutor(table, newProcessTable(), newTestRecordStore(t, t.TempDir()))
	return newMux(table, exe, testToken, "")
}

func serve(h http.Handler, method, path, authorization string) int {
	req := httptest.NewRequest(method, path, strings.NewReader(`{}`))
	if authorization != "" {
		req.Header.Set("Authorization", authorization)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec.Code
}

func TestExecToken_HealthStaysOpen(t *testing.T) {
	if code := serve(routes(t), http.MethodGet, "/health", ""); code != http.StatusOK {
		t.Fatalf("/health with no token: got %d, want 200", code)
	}
}

func TestExecToken_RefusesAMissingOrWrongToken(t *testing.T) {
	h := routes(t)
	for _, path := range []struct{ method, path string }{
		{http.MethodPost, "/exec"},
		{http.MethodGet, "/exec/" + testExecID},
		{http.MethodGet, "/preview/index.html"},
	} {
		for _, auth := range []string{"", "Bearer wrong", testToken, "Bearer " + testToken + "x"} {
			if code := serve(h, path.method, path.path, auth); code != http.StatusUnauthorized {
				t.Fatalf("%s %s with %q: got %d, want 401", path.method, path.path, auth, code)
			}
		}
	}
}

func TestExecToken_TheRightTokenPasses(t *testing.T) {
	// An unknown exec id answers 404 once the token passes, thus the code is not 401.
	if code := serve(routes(t), http.MethodGet, "/exec/"+testExecID, "Bearer "+testToken); code == http.StatusUnauthorized {
		t.Fatalf("the right token was refused")
	}
}

func TestTakeExecToken_NoTokenRefusesTheStart(t *testing.T) {
	t.Setenv(envExecToken, "")

	if _, err := takeExecToken(); !errors.Is(err, errNoExecToken) {
		t.Fatalf("got %v, want errNoExecToken", err)
	}
}

func TestTakeExecToken_AFileThatIsNoPipeRefusesTheStart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "chosen")
	if err := os.WriteFile(path, []byte("chosen"), 0o600); err != nil {
		t.Fatalf("write the file: %v", err)
	}
	file, err := os.Open(path)
	if err != nil {
		t.Fatalf("open the file: %v", err)
	}
	fd, err := syscall.Dup(int(file.Fd()))
	if err := errors.Join(err, file.Close()); err != nil {
		t.Fatalf("duplicate the file: %v", err)
	}
	t.Setenv(envExecToken, "")
	t.Setenv(envExecTokenFD, strconv.Itoa(fd))

	if token, err := takeExecToken(); !errors.Is(err, errNoExecToken) {
		t.Fatalf("got the token %q and %v, want errNoExecToken", token, err)
	}
}

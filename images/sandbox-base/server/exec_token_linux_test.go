package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// startServer builds the server and starts it as a machine does: with the token in its first env. It returns the address.
func startServer(t *testing.T) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "sandbox-server")
	if out, err := exec.CommandContext(t.Context(), "go", "build", "-o", bin, ".").CombinedOutput(); err != nil {
		t.Fatalf("go build: %v\n%s", err, out)
	}
	var lc net.ListenConfig
	l, err := lc.Listen(t.Context(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("no free port: %v", err)
	}
	_, port, err := net.SplitHostPort(l.Addr().String())
	if err != nil {
		t.Fatalf("split the address: %v", err)
	}
	if err := l.Close(); err != nil {
		t.Fatalf("release the port: %v", err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	server := exec.CommandContext(ctx, bin)
	server.Env = append(os.Environ(), envExecToken+"="+testToken, "SANDBOX_SERVER_PORT="+port, envExecRecordDir+"="+t.TempDir())
	server.Stderr = os.Stderr
	if err := server.Start(); err != nil {
		t.Fatalf("start the server: %v", err)
	}
	t.Cleanup(func() {
		cancel()
		// SAFETY: the cancel killed the server, thus its error says nothing.
		_ = server.Wait()
	})
	t.Setenv("SERVER_PID", strconv.Itoa(server.Process.Pid))
	addr := "http://127.0.0.1:" + port
	for range 100 {
		if code, _ := request(t, http.MethodGet, addr+"/health", nil); code == http.StatusOK {
			return addr
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("the server did not start")
	return ""
}

func request(t *testing.T, method, url string, body []byte) (int, []byte) {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), method, url, bytes.NewReader(body))
	if err != nil {
		t.Fatalf("make the request: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+testToken)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, nil
	}
	defer func() {
		// SAFETY: the read of the whole body gives each error that matters to the test.
		_ = res.Body.Close()
	}()
	got, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatalf("read the answer: %v", err)
	}
	return res.StatusCode, got
}

// outputOf runs a shell line through the server and returns what it printed.
func outputOf(t *testing.T, addr, execID, line string) string {
	t.Helper()
	body, err := json.Marshal(execSubmitRequest{Command: []string{"sh", "-c", line}, ExecID: execID})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if code, got := request(t, http.MethodPost, addr+"/exec", body); code != http.StatusAccepted {
		t.Fatalf("submit: %d %s", code, got)
	}
	for range 200 {
		_, got := request(t, http.MethodGet, addr+"/exec/"+execID+"?since=0", nil)
		var poll struct {
			Result *struct {
				Stdout string `json:"stdout"`
			} `json:"result"`
		}
		if err := json.Unmarshal(got, &poll); err != nil {
			t.Fatalf("read the poll: %v", err)
		}
		if poll.Result != nil {
			return poll.Result.Stdout
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("the command did not end")
	return ""
}

func TestExecToken_NoCommandReadsItFromTheServerProcess(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root reads each process: run the test as the user of a sandbox")
	}
	addr := startServer(t)
	proc := "/proc/" + os.Getenv("SERVER_PID")

	for i, line := range []string{
		fmt.Sprintf("tr '\\0' '\\n' < %s/environ", proc),
		fmt.Sprintf("cat %s/cmdline %s/fd/* 2>/dev/null < /dev/null", proc, proc),
		"env",
	} {
		if out := outputOf(t, addr, fmt.Sprintf("read-%d", i), "timeout 2 "+"sh -c '"+strings.ReplaceAll(line, "'", `'\''`)+"'; echo probed"); strings.Contains(out, testToken) || !strings.Contains(out, "probed") {
			t.Errorf("a command read the token with %q, or the probe did not run: %d bytes", line, len(out))
		}
	}
	if out := outputOf(t, addr, "read-mem", fmt.Sprintf("head -c 0 %s/mem && echo open || echo refused", proc)); strings.TrimSpace(out) != "refused" {
		t.Errorf("a command can open the memory of the server: %q", out)
	}
}

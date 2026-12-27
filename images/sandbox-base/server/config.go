package main

import (
	"crypto/subtle"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"syscall"
)

const (
	envTreeDiffRoot     = "SANDBOX_TREE_DIFF_ROOT"
	envTreeDiffInterval = "SANDBOX_TREE_DIFF_INTERVAL_MS"
	envEgressFirewall   = "SANDBOX_EGRESS_FIREWALL"
	envExecToken        = "SANDBOX_EXEC_TOKEN"
	// The pipe with the exec token, from the first start of the server to the second one.
	envExecTokenFD = "SANDBOX_EXEC_TOKEN_FD"
)

// errNoExecToken refuses a start with no exec token: each route but /health
// would then refuse each request.
var errNoExecToken = errors.New(envExecToken + " is not set: the harness gives each machine an exec token, and the server refuses each exec without it")

// takeExecToken gives the exec token, and leaves it in no place that a command
// can read. A command has the uid of this server, and the kernel shows the env
// that a process started with in /proc, also after an Unsetenv. Thus the first
// start puts the token into a pipe and runs this program again without it, and
// the second start reads the pipe.
func takeExecToken() (string, error) {
	if token := os.Getenv(envExecToken); token != "" {
		return "", restartWithoutToken(token)
	}
	fdText := os.Getenv(envExecTokenFD)
	if err := os.Unsetenv(envExecTokenFD); err != nil {
		return "", fmt.Errorf("remove %s from the env: %w", envExecTokenFD, err)
	}
	fd, err := strconv.Atoi(fdText)
	if err != nil {
		return "", errNoExecToken
	}
	if err := forbidProcessRead(); err != nil {
		return "", fmt.Errorf("hide the memory of the server: %w", err)
	}
	pipe := os.NewFile(uintptr(fd), "exec token")
	if pipe == nil {
		return "", errNoExecToken
	}
	info, err := pipe.Stat()
	if err != nil || info.Mode()&os.ModeNamedPipe == 0 {
		return "", errors.Join(errNoExecToken, err, pipe.Close())
	}
	token, err := io.ReadAll(pipe)
	if err := errors.Join(err, pipe.Close()); err != nil {
		return "", fmt.Errorf("read the exec token: %w", err)
	}
	if len(token) == 0 {
		return "", errNoExecToken
	}
	return string(token), nil
}

// restartWithoutToken replaces this process with a new start of the same
// program, which reads the token from a pipe. It returns only an error.
func restartWithoutToken(token string) error {
	read, write, err := os.Pipe()
	if err != nil {
		return fmt.Errorf("make the pipe of the exec token: %w", err)
	}
	// The token is far smaller than the buffer of a pipe, thus the write does not wait for a reader.
	_, err = write.WriteString(token)
	if err := errors.Join(err, write.Close()); err != nil {
		return fmt.Errorf("write the exec token: %w", err)
	}
	// The files of `os` close at an exec, and a duplicate stays open.
	fd, err := syscall.Dup(int(read.Fd()))
	runtime.KeepAlive(read)
	if err != nil {
		return fmt.Errorf("keep the pipe of the exec token: %w", err)
	}
	program, err := os.Executable()
	if err != nil {
		return fmt.Errorf("find the server program: %w", err)
	}
	env := slices.DeleteFunc(os.Environ(), func(kv string) bool {
		return strings.HasPrefix(kv, envExecToken+"=") || strings.HasPrefix(kv, envExecTokenFD+"=")
	})
	err = syscall.Exec(program, os.Args, append(env, fmt.Sprintf("%s=%d", envExecTokenFD, fd))) //nolint:gosec // G204: the program is this one
	return fmt.Errorf("start the server again: %w", err)
}

// requireExecToken lets a request through only with `Authorization: Bearer
// <token>`. The compare runs in constant time for a value of the right length.
func requireExecToken(token string, next http.Handler) http.Handler {
	want := []byte("Bearer " + token)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), want) != 1 {
			writeJSONResponse(w, http.StatusUnauthorized, map[string]string{"error": "missing or wrong exec token"})
			return
		}
		next.ServeHTTP(w, r)
	})
}

// errRootGroup is the refusal of a server that holds gid 0 of root under the firewall flag.
var errRootGroup = errors.New("SANDBOX_EGRESS_FIREWALL=1 but the server holds gid 0 of root: the entrypoint's privilege drop kept the groups of root")

// verifyPrivilegeDrop fails closed on a broken egress-confinement chain.
// SANDBOX_EGRESS_FIREWALL=1 promises the image's root entrypoint installed
// the egress firewall and dropped to the workload uid before exec'ing this
// server; euid 0 under that flag proves the chain did not run, leaving the
// container root, CAP_NET_ADMIN-holding, and unconfined while looking healthy
// from the host. Refusing to start makes that a loud create-time failure.
// Without the flag (K8s) the uid is not this check's concern.
//
// The gid 0 of root is refused the same way, as the primary gid and as a
// supplementary gid. A drop that kept the groups of the container root, for
// example a keep-groups drop on an engine that did not keep the groups of the
// host user, leaves the workload in the root group of the image.
func verifyPrivilegeDrop(firewallFlag string, euid, egid int, groups []int) error {
	if firewallFlag != "1" {
		return nil
	}
	if euid == 0 {
		return errors.New("SANDBOX_EGRESS_FIREWALL=1 but the server is running as root: the entrypoint's firewall+privilege-drop did not run (does the image override ENTRYPOINT?)")
	}
	if egid == 0 || slices.Contains(groups, 0) {
		return errRootGroup
	}
	return nil
}

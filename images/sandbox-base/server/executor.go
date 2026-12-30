package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// maxExecBodyBytes caps how much of a POST /exec body the server will buffer,
// and thus the memory cost that a peer able to reach the port can impose. Sized
// generously because `write_file` ships whole files base64-inflated inside the
// command array; 16 MiB is far above any LLM-written payload while still
// bounding a garbage flood.
const maxExecBodyBytes = 16 << 20

// execSubmitRequest is the new submit-and-return body for POST /exec.
// StdoutByteCap/StderrByteCap bound how much of each stream is retained and
// returned. Absent or 0 means unbounded, which is what a host that predates the
// field sends — the host caps on receipt either way, so an old host talking to a
// new server behaves exactly as before.
type execSubmitRequest struct {
	Command        []string          `json:"command"`
	ExecID         string            `json:"execId"`
	Cwd            string            `json:"cwd,omitempty"`
	Env            map[string]string `json:"env,omitempty"`
	TimeoutSeconds int               `json:"timeoutSeconds,omitempty"`
	StdoutByteCap  int               `json:"stdoutByteCap,omitempty"`
	StderrByteCap  int               `json:"stderrByteCap,omitempty"`
}

type execSubmitResponse struct {
	ExecID string `json:"execId"`
	Status string `json:"status"`
}

// eventPayload is one buffered progress event for tree-diff and related
// on-change events. The Kind discriminator carries the event family.
type eventPayload struct {
	ExecID    string    `json:"execId"`
	Kind      string    `json:"kind"` // "file-tree" | "tool-activity" | "phase"
	Timestamp int64     `json:"timestamp"`
	Tree      *treeDiff `json:"tree,omitempty"`
}

// completionPayload is the terminal result that a poll serves as `result`.
type completionPayload struct {
	ExecID           string             `json:"execId"`
	ExitCode         int                `json:"exitCode"`
	Stdout           string             `json:"stdout"`
	Stderr           string             `json:"stderr"`
	StdoutTruncated  bool               `json:"stdoutTruncated,omitempty"`
	StderrTruncated  bool               `json:"stderrTruncated,omitempty"`
	StdoutTotalBytes int64              `json:"stdoutTotalBytes,omitempty"`
	StderrTotalBytes int64              `json:"stderrTotalBytes,omitempty"`
	DurationMs       int64              `json:"durationMs"`
	TimedOut         bool               `json:"timedOut,omitempty"`
	Provenance       *provenancePayload `json:"provenance,omitempty"`
	Usage            *resourceUsage     `json:"usage,omitempty"`
}

// resourceUsage is what one exec cost the sandbox, as the kernel accounted it
// at reap time (`resource_usage_linux.go`). It rides the served terminal
// result so the host can size its sandboxes from the peak
// each command actually reached, rather than from per-pod kubelet metrics.
//
// The frame is a pointer, thus a command that never spawned carries no frame at
// all and a genuine zero stays a measurement. Both members are always present
// inside a frame that is present.
type resourceUsage struct {
	// Peak resident set size of the command and of every descendant it waited
	// for, in bytes.
	PeakMemoryBytes int64 `json:"peakMemoryBytes"`
	// User plus system CPU time of that same tree, in milliseconds.
	CPUMillis int64 `json:"cpuMillis"`
}

type provenancePayload struct {
	Disabled  bool              `json:"disabled,omitempty"`
	Truncated bool              `json:"truncated,omitempty"`
	Reads     []ProvenanceEntry `json:"reads,omitempty"`
	Writes    []ProvenanceEntry `json:"writes,omitempty"`
	Deletes   []ProvenanceEntry `json:"deletes,omitempty"`
}

// execTempRoot holds the temporary directory of each exec.
const execTempRoot = "/tmp"

// executor runs each submitted command and records its events and terminal
// result in the exec table for the host to poll. It writes each record to the
// record store too, at the submit and at the end. One executor per server.
type executor struct {
	table   *execTable
	procs   *processTable
	records *recordStore
}

func newExecutor(table *execTable, procs *processTable, records *recordStore) *executor {
	return &executor{table: table, procs: procs, records: records}
}

// handle is the POST /exec submit handler. Validates the request, dedups by
// execId, spawns the background goroutine on a fresh execId, and returns 202.
func (e *executor) handle(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONResponse(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, maxExecBodyBytes)
	body, err := io.ReadAll(r.Body)
	if err != nil {
		if _, ok := errors.AsType[*http.MaxBytesError](err); ok {
			writeJSONResponse(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "body too large"})
			return
		}
		writeJSONResponse(w, http.StatusBadRequest, map[string]string{"error": "could not read body"})
		return
	}

	var req execSubmitRequest
	if err := json.Unmarshal(body, &req); err != nil {
		writeJSONResponse(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return
	}
	if strings.TrimSpace(req.ExecID) == "" {
		writeJSONResponse(w, http.StatusBadRequest, map[string]string{"error": "execId required"})
		return
	}
	if len(req.Command) == 0 {
		writeJSONResponse(w, http.StatusBadRequest, map[string]string{"error": "command is required"})
		return
	}

	traceID := extractTraceID(r)
	status, isNew := e.table.reserve(req.ExecID)
	emitLog(execSubmittedLog{
		Level: "info", Time: nowRFC3339(), Event: "exec.submitted",
		ExecID: req.ExecID, DedupHit: !isNew,
	})

	if !isNew {
		writeJSONResponse(w, http.StatusAccepted, execSubmitResponse{ExecID: req.ExecID, Status: string(status)})
		return
	}

	// The running record reaches the store before the command starts. Thus a
	// replacement machine knows of each command that started, and it reports a
	// cut command as lost instead of a second run.
	if rec, ok := e.table.persistedOf(req.ExecID); ok {
		if err := e.records.write(rec); err != nil {
			log.Printf("[records] %v", err)
			e.table.forget(req.ExecID)
			writeJSONResponse(w, http.StatusInternalServerError, map[string]string{"error": "the exec record could not be written"})
			return
		}
	}

	//nolint:boundedfanout // the submit returns before the exec ends, and killAll at shutdown stops the command that run waits on
	go e.run(context.WithoutCancel(r.Context()), req, traceID)
	writeJSONResponse(w, http.StatusAccepted, execSubmitResponse{ExecID: req.ExecID, Status: string(execStatusRunning)})
}

// run executes the command in the background. It owns the full lifecycle:
// spawn, structured logs, tree-diff events, and the terminal result.
func (e *executor) run(rootCtx context.Context, req execSubmitRequest, traceID string) {
	cmdStr := truncateCommand(req.Command, commandMaxLen)
	startedAt := time.Now()

	var ctx context.Context
	var cancel context.CancelFunc
	if req.TimeoutSeconds > 0 {
		ctx, cancel = context.WithTimeout(rootCtx, time.Duration(req.TimeoutSeconds)*time.Second)
	} else {
		ctx, cancel = context.WithCancel(rootCtx)
	}
	defer cancel()

	cmd := buildCommand(ctx, req)

	provTracker := NewProvenanceTracker(
		fmt.Sprintf("%s-%d", sanitizeForFilename(req.ExecID), time.Now().UnixNano()),
		provenanceWatchDirs(),
	)
	provenanceDisabled := false
	if err := provTracker.Start(); err != nil {
		log.Printf("[provenance] tracker start failed: %v", err)
		provenanceDisabled = true
	}
	cmd.Env = append(cmd.Env, provTracker.Env()...)

	// Each exec gets its own temporary directory, and the directory goes when the
	// exec ends. Thus no exec keeps state for a later exec outside the mounts, and
	// a replacement machine loses nothing that an exec of the lease can read.
	tmpDir, err := os.MkdirTemp(execTempRoot, "exec-")
	if err != nil {
		e.failBeforeSpawn(req.ExecID, traceID, cmdStr, req.Cwd, startedAt, fmt.Sprintf("sandbox-server: exec temp dir: %s", err), provTracker, provenanceDisabled)
		return
	}
	// The directory goes before the result is visible, and the defer covers each early return.
	removeTmp := sync.OnceFunc(func() { removeExecTempDir(req.ExecID, tmpDir) })
	defer removeTmp()
	// The last value of a key wins in `cmd.Env`, thus a TMPDIR of the request cannot replace this one.
	cmd.Env = append(cmd.Env, "TMPDIR="+tmpDir)

	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		e.failBeforeSpawn(req.ExecID, traceID, cmdStr, req.Cwd, startedAt, fmt.Sprintf("stdout pipe: %s", err), provTracker, provenanceDisabled)
		return
	}
	stderrPipe, err := cmd.StderrPipe()
	if err != nil {
		e.failBeforeSpawn(req.ExecID, traceID, cmdStr, req.Cwd, startedAt, fmt.Sprintf("stderr pipe: %s", err), provTracker, provenanceDisabled)
		return
	}

	if err := cmd.Start(); err != nil {
		e.failBeforeSpawn(req.ExecID, traceID, cmdStr, req.Cwd, startedAt, fmt.Sprintf("sandbox-server: spawn failed: %s", err), provTracker, provenanceDisabled)
		return
	}

	pid := cmd.Process.Pid
	e.table.setPID(req.ExecID, pid)
	if e.procs != nil {
		e.procs.add(pid, &processEntry{cmd: cmd, cancel: cancel})
		defer e.procs.remove(pid)
	}

	emitLog(execStartLog{
		Level: "info", Time: nowRFC3339(), Event: "exec.start",
		TraceID: traceID, ExecID: req.ExecID, Command: cmdStr, Cwd: req.Cwd, PID: pid,
	})

	stderrBuf := newStderrRingBuffer()
	var stderrBufMu sync.Mutex
	stdoutBuilder := &capturingBuilder{byteCap: req.StdoutByteCap}
	stderrBuilder := &capturingBuilder{byteCap: req.StderrByteCap}

	var wg sync.WaitGroup
	wg.Add(2)
	go capturePipe(stdoutPipe, "stdout", traceID, req.ExecID, pid, stdoutBuilder, nil, nil, &wg)
	go capturePipe(stderrPipe, "stderr", traceID, req.ExecID, pid, stderrBuilder, stderrBuf, &stderrBufMu, &wg)

	diffStop := e.startTreeDiffer(ctx, req)

	wg.Wait()
	waitErr := cmd.Wait()
	durationMs := time.Since(startedAt).Milliseconds()
	removeTmp()

	if diffStop != nil {
		diffStop()
	}

	exitCode := 0
	timedOut := false
	if waitErr != nil {
		if exitErr, ok := errors.AsType[*exec.ExitError](waitErr); ok {
			exitCode = exitErr.ExitCode()
		} else {
			exitCode = 1
		}
		if ctx.Err() == context.DeadlineExceeded {
			exitCode = timeoutExitCode
			timedOut = true
		}
	}

	usage := execResourceUsage(cmd.ProcessState)

	provResult := provTracker.Stop()
	prov := &provenancePayload{
		Disabled:  provenanceDisabled,
		Truncated: provResult.Incomplete,
		Reads:     provResult.Reads,
		Writes:    provResult.Writes,
		Deletes:   provResult.Deletes,
	}

	stdout := stdoutBuilder.String()
	stderr := stderrBuilder.String()
	stdoutTruncated := stdoutBuilder.truncated()
	stderrTruncated := stderrBuilder.truncated()
	stdoutTotal := stdoutBuilder.totalBytes()
	stderrTotal := stderrBuilder.totalBytes()

	status := execStatusCompleted
	if exitCode != 0 {
		status = execStatusFailed
	}
	e.table.complete(req.ExecID, status, &execResult{
		ExitCode:         exitCode,
		Stdout:           stdout,
		Stderr:           stderr,
		StdoutTruncated:  stdoutTruncated,
		StderrTruncated:  stderrTruncated,
		StdoutTotalBytes: stdoutTotal,
		StderrTotalBytes: stderrTotal,
		DurationMs:       durationMs,
		TimedOut:         timedOut,
		Usage:            usage,
	})

	now := nowRFC3339()
	if exitCode == 0 {
		emitLog(execEndLog{
			Level: "info", Time: now, Event: "exec.end",
			TraceID: traceID, ExecID: req.ExecID, PID: pid, ExitCode: 0, DurationMs: durationMs,
		})
	} else {
		stderrBufMu.Lock()
		tail := stderrBuf.tail()
		stderrBufMu.Unlock()
		emitLog(execFailLog{
			Level: "warn", Time: now, Event: "exec.fail",
			TraceID: traceID, ExecID: req.ExecID, PID: pid, ExitCode: exitCode, DurationMs: durationMs,
			TimedOut: timedOut, StderrTail: tail,
		})
	}

	e.recordCompletion(req.ExecID, completionPayload{
		ExecID:           req.ExecID,
		ExitCode:         exitCode,
		Stdout:           stdout,
		Stderr:           stderr,
		StdoutTruncated:  stdoutTruncated,
		StderrTruncated:  stderrTruncated,
		StdoutTotalBytes: stdoutTotal,
		StderrTotalBytes: stderrTotal,
		DurationMs:       durationMs,
		TimedOut:         timedOut,
		Provenance:       prov,
		Usage:            usage,
	})
}

func (e *executor) failBeforeSpawn(execID, traceID, cmdStr, cwd string, startedAt time.Time, errMsg string, tracker *ProvenanceTracker, provenanceDisabled bool) {
	durationMs := time.Since(startedAt).Milliseconds()
	now := nowRFC3339()
	emitLog(execStartLog{
		Level: "info", Time: now, Event: "exec.start",
		TraceID: traceID, ExecID: execID, Command: cmdStr, Cwd: cwd, PID: 0,
	})
	emitLog(execFailLog{
		Level: "warn", Time: now, Event: "exec.fail",
		TraceID: traceID, ExecID: execID, PID: 0, ExitCode: 127,
		DurationMs: durationMs, StderrTail: errMsg,
	})

	tracker.Stop()
	e.table.complete(execID, execStatusFailed, &execResult{
		ExitCode: 127, Stderr: errMsg, DurationMs: durationMs,
	})

	prov := &provenancePayload{Disabled: provenanceDisabled}
	e.recordCompletion(execID, completionPayload{
		ExecID: execID, ExitCode: 127, Stderr: errMsg, DurationMs: durationMs, Provenance: prov,
	})
}

// recordCompletion stores the terminal result bytes in the record store, and
// then in the exec table, where `GET /exec/{execId}` serves them as `result`.
// Thus the record is on the volume before the host can read the result.
func (e *executor) recordCompletion(execID string, payload completionPayload) {
	body, err := json.Marshal(payload)
	if err != nil {
		log.Printf("[completion] marshal failed for %s: %v", execID, err)
		return
	}
	if rec, ok := e.table.persistedOf(execID); ok {
		rec.Completion = body
		// A failed write leaves the result in memory, and this process still
		// serves it. Only a replacement machine then reports the exec as lost.
		if err := e.records.write(rec); err != nil {
			log.Printf("[records] %v", err)
		}
	}
	e.table.setCompletionBody(execID, body)
}

func removeExecTempDir(execID, dir string) {
	if err := os.RemoveAll(dir); err != nil {
		log.Printf("[exec] remove the temporary directory of %s: %v", execID, err)
	}
}

// startTreeDiffer launches the periodic tree-diff loop for an exec. Returns a
// stop function (nil when no diff root is configured for this exec).
func (e *executor) startTreeDiffer(ctx context.Context, req execSubmitRequest) func() {
	root := treeDiffRootForExec(req.Cwd)
	if root == "" {
		return nil
	}
	d := newTreeDiffer(root)
	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Go(func() {
		ticker := time.NewTicker(treeDiffInterval())
		defer ticker.Stop()
		for {
			select {
			case <-stop:
				return
			case <-ctx.Done():
				return
			case <-ticker.C:
				delta, changed := d.tick()
				if !changed {
					continue
				}
				e.emitTreeEvent(req.ExecID, delta)
			}
		}
	})
	return func() {
		close(stop)
		wg.Wait()
		if delta, changed := d.tick(); changed {
			e.emitTreeEvent(req.ExecID, delta)
		}
	}
}

func (e *executor) emitTreeEvent(execID string, delta treeDiff) {
	body, err := json.Marshal(eventPayload{
		ExecID:    execID,
		Kind:      "file-tree",
		Timestamp: time.Now().Unix(),
		Tree:      &delta,
	})
	if err != nil {
		log.Printf("[event] marshal failed for %s: %v", execID, err)
		return
	}
	e.table.appendEvent(execID, body)
}

// treeDiffRootForExec returns the directory to snapshot for an exec. The cwd
// from the submit takes precedence; otherwise the configured server-wide root.
//
// cwd is trusted control-plane input from the harness, which already dictates
// the command to run (see buildCommand). cleanSnapshotRoot then
// normalises it and rejects `..` traversal as defense-in-depth.
//
// The residual CodeQL go/path-injection finding is accepted by design:
// filepath.Clean is not a containment sanitizer and there is no configured base
// to contain against (SANDBOX_TREE_DIFF_ROOT is optional and unset in practice),
// so the harness can still name any absolute directory. The harness can already
// read any file via the command it runs, so snapshotting arbitrary directory
// metadata is no escalation over the existing trust boundary.
func treeDiffRootForExec(cwd string) string {
	if root := cleanSnapshotRoot(cwd); root != "" {
		return root
	}
	return cleanSnapshotRoot(os.Getenv(envTreeDiffRoot))
}

// cleanSnapshotRoot normalises a candidate snapshot root and returns it only
// when it is a traversal-free path resolving to an existing directory; it
// returns "" otherwise. filepath.Clean collapses any interior `..`; the
// residual check rejects a path that still climbs above the name it was given.
func cleanSnapshotRoot(path string) string {
	if path == "" {
		return ""
	}
	cleaned := filepath.Clean(path)
	if cleaned == ".." || strings.HasPrefix(cleaned, ".."+string(os.PathSeparator)) {
		return ""
	}
	//nolint:gosec // G703: the harness names the directory, as treeDiffRootForExec explains.
	if info, err := os.Stat(cleaned); err == nil && info.IsDir() { // codeql[go/path-injection]
		return cleaned
	}
	return ""
}

// buildCommand wraps a single-string command in `sh -c` (matching the prior
// behavior); multi-element commands invoke execve directly.
func buildCommand(ctx context.Context, req execSubmitRequest) *exec.Cmd {
	var cmd *exec.Cmd
	// req.Command is trusted control-plane input: the network admits only the
	// harness to this port (Docker publishes it on 127.0.0.1 and each sandbox
	// denies egress; K8s applies a NetworkPolicy). Executing that command is this
	// server's sole purpose and the sandbox container is the isolation boundary,
	// so there is no lower-trust principal whose data is interpolated here. The
	// single-element form is a deliberate shell one-liner passed as one discrete
	// `sh -c` argument (no interpolation into a larger string); the multi-element
	// form is already the safe explicit-argv exec, with no shell involved.
	if len(req.Command) == 1 {
		//nolint:gosec // G204: the server runs the command of the harness, as the comment above explains.
		cmd = exec.CommandContext(ctx, "sh", "-c", req.Command[0]) // codeql[go/command-injection]
	} else {
		//nolint:gosec // G204: the server runs the command of the harness, as the comment above explains.
		cmd = exec.CommandContext(ctx, req.Command[0], req.Command[1:]...) // codeql[go/command-injection]
	}
	if req.Cwd != "" {
		cmd.Dir = req.Cwd
	}
	cmd.Env = os.Environ()
	for k, v := range req.Env {
		cmd.Env = append(cmd.Env, k+"="+v)
	}
	return cmd
}

// capturingBuilder is a goroutine-safe in-memory accumulator for stdout/stderr.
//
// Retention is bounded by byteCap: bytes past it are counted and dropped rather
// than buffered, so a command that writes a whole dataset to stdout costs the
// cap rather than the dataset. total keeps the true size, which is what lets a
// caller tell "printed nothing" apart from "printed more than we kept". A
// byteCap of 0 retains everything.
type capturingBuilder struct {
	mu      sync.Mutex
	buf     strings.Builder
	byteCap int
	total   int64
}

func (c *capturingBuilder) Write(p []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	written := len(p)
	c.total += int64(written)
	if c.byteCap <= 0 {
		return c.buf.Write(p)
	}
	if room := c.byteCap - c.buf.Len(); room > 0 {
		if len(p) > room {
			p = p[:room]
		}
		if _, err := c.buf.Write(p); err != nil {
			return 0, err
		}
	}
	// Report the whole write as accepted. A short count with no error is an
	// io.Writer contract violation that surfaces in callers as io.ErrShortWrite,
	// and the pipe reader is not the party that fails when retention runs out.
	return written, nil
}

func (c *capturingBuilder) String() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return trimPartialRune(c.buf.String())
}

// totalBytes is what the command produced, retained or not.
func (c *capturingBuilder) totalBytes() int64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.total
}

// truncated reports whether anything was dropped.
func (c *capturingBuilder) truncated() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.byteCap > 0 && c.total > int64(c.buf.Len())
}

// trimPartialRune drops a trailing partial UTF-8 sequence. The cap lands on a
// byte boundary, which can fall mid-rune; the remainder would otherwise reach
// the host as U+FFFD.
func trimPartialRune(s string) string {
	if s == "" || utf8.ValidString(s) {
		return s
	}
	for i := len(s) - 1; i >= 0 && i > len(s)-utf8.UTFMax-1; i-- {
		if utf8.RuneStart(s[i]) && utf8.ValidString(s[:i]) {
			return s[:i]
		}
	}
	return s
}

// maxCapturedLineBytes caps how much of one line goes into the stderr ring
// buffer and debug log. Larger lines still stream through capturingBuilder.
const maxCapturedLineBytes = 1024 * 1024

// capturePipe reads a sub-process pipe into builder without stopping on long
// lines, emits the debug-level per-line log if SANDBOX_LOG_LEVEL=debug, and
// tees stderr lines into the ring buffer if provided.
func capturePipe(pipe io.ReadCloser, kind, traceID, execID string, pid int, builder *capturingBuilder, stderrBuf *stderrRingBuffer, stderrBufMu *sync.Mutex, wg *sync.WaitGroup) {
	defer wg.Done()
	reader := bufio.NewReaderSize(pipe, 64*1024)
	var lineBuf []byte
	lineTruncated := false
	flushLine := func() {
		line := strings.TrimSuffix(string(lineBuf), "\r")
		if lineTruncated {
			line = trimPartialRune(line) + " [truncated]"
		}
		if stderrBuf != nil {
			stderrBufMu.Lock()
			stderrBuf.add(line)
			stderrBufMu.Unlock()
		}
		if sandboxLogLevel == logLevelDebug {
			emitLog(execOutputLog{
				Level: "debug", Time: nowRFC3339(),
				Event:   "exec." + kind,
				TraceID: traceID, ExecID: execID, PID: pid, Data: line + "\n",
			})
		}
		lineBuf = lineBuf[:0]
		lineTruncated = false
	}
	for {
		chunk, err := reader.ReadSlice('\n')
		if len(chunk) > 0 {
			// SAFETY: capturingBuilder writes only to a strings.Builder, whose Write always returns a nil error.
			_, _ = builder.Write(chunk)
			content := chunk
			if err == nil {
				content = bytes.TrimSuffix(content, []byte{'\n'})
			}
			if room := maxCapturedLineBytes - len(lineBuf); room > 0 {
				take := min(len(content), room)
				lineBuf = append(lineBuf, content[:take]...)
				if take < len(content) {
					lineTruncated = true
				}
			} else if len(content) > 0 {
				lineTruncated = true
			}
		}
		if err == nil {
			flushLine()
			continue
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		if len(lineBuf) > 0 || lineTruncated {
			flushLine()
		}
		if !errors.Is(err, io.EOF) {
			log.Printf("[sandbox-server] %s read error for exec %s pid %d: %v", kind, execID, pid, err)
		}
		return
	}
}

func nowRFC3339() string {
	return time.Now().UTC().Format(time.RFC3339)
}

// sanitizeForFilename keeps the provenance socket path filesystem-safe.
func sanitizeForFilename(s string) string {
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else {
			b.WriteRune('_')
		}
	}
	return b.String()
}

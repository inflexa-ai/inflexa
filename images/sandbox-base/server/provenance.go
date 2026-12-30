package main

import (
	"bufio"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
)

// ── Configuration ──────────────────────────────────────────────

const (
	// Max datagram size for provenance reports
	provenanceBufSize = 65536
	// Time to wait for late-arriving datagrams after process exit
	provenanceDrainTimeout = 200 * time.Millisecond
	// Most bytes read from the R provenance log so a sparse or growing file cannot hold exec completion open.
	maxRlogBytes = 16 * 1024 * 1024
)

// Paths to provenance hook files in the container image.
const (
	siteCustomizePath = "/opt/provenance/sitecustomize.py"
	siteCustomizeDir  = "/opt/provenance"
	rProfilePath      = "/opt/provenance/Rprofile.site"
	ldPreloadPath     = "/opt/provenance/provtrack.so"
)

// ── Types ──────────────────────────────────────────────────────

// provenanceDatagram is the JSON format sent by hooks.
type provenanceDatagram struct {
	Timestamp float64 `json:"t"`
	Path      string  `json:"p"`
	PID       int     `json:"pid"`
	Layer     string  `json:"layer"`
	Op        string  `json:"op"` // "read", "write", "delete"
}

// ProvenanceEntry is a single tracked file operation with layer attribution.
type ProvenanceEntry struct {
	Path   string   `json:"path"`
	Layers []string `json:"layers"`
}

// ProvenanceTracker collects file-read provenance from interpreter hooks,
// LD_PRELOAD, and inotify during a single command execution.
type ProvenanceTracker struct {
	// Retained only to correlate the hashed socket filename back to the exec
	// it belongs to in the logs.
	id         string
	socketPath string
	rlogPath   string
	watchDirs  []string

	// Socket listener
	listener net.PacketConn
	stopCh   chan struct{}
	wg       sync.WaitGroup

	// Collected operations: op → (path → set of layers)
	mu         sync.Mutex
	ops        map[string]map[string]map[string]bool // op → path → layers
	incomplete bool

	// Presence probe for read reports. Left nil outside tests, where the
	// watch-dir cases inject one to stay off the real filesystem.
	pathExists func(string) bool

	// Inotify state (Linux-only, see provenance_inotify_linux.go)
	inotify inotifyWatcher
}

// ── Constructor / lifecycle ────────────────────────────────────

// NewProvenanceTracker creates a tracker with a unique socket path.
//
// The path is derived from a hash of id rather than id itself, so it is a fixed
// 31 bytes whatever the caller passes. A pathname AF_UNIX socket is capped at
// 107 bytes by sun_path (`struct sockaddr_un`; Go rejects an over-long name
// client-side, before the bind syscall, as a bare EINVAL), and id embeds a DBOS
// workflow id whose length nothing on this side can see or bound. Nothing reads
// the filename — children receive the path only through PROVENANCE_SOCKET — so
// making it opaque costs nothing.
func NewProvenanceTracker(id string, watchDirs []string) *ProvenanceTracker {
	sum := sha256.Sum256([]byte(id))
	socketPath := fmt.Sprintf("/tmp/prov-%x.sock", sum[:8])
	pt := &ProvenanceTracker{
		id:         id,
		socketPath: socketPath,
		rlogPath:   socketPath + ".rlog",
		watchDirs:  watchDirs,
		stopCh:     make(chan struct{}),
		ops: map[string]map[string]map[string]bool{
			"read":   {},
			"write":  {},
			"delete": {},
		},
	}
	pt.inotify = newInotifyWatcher(pt)
	return pt
}

// Start creates the socket, starts the listener, and sets up inotify watches.
func (pt *ProvenanceTracker) Start() error {
	// SAFETY: the paths hash an ID that holds a nanosecond stamp, thus no file is
	// there in the normal case. A socket file that stays makes ListenUnixgram fail.
	_ = os.Remove(pt.socketPath)
	// SAFETY: see the socket path above.
	_ = os.Remove(pt.rlogPath)

	// Create DGRAM listener
	addr := &net.UnixAddr{Name: pt.socketPath, Net: "unixgram"}
	conn, err := net.ListenUnixgram("unixgram", addr)
	if err != nil {
		return fmt.Errorf("provenance socket: %w", err)
	}
	pt.listener = conn
	log.Printf("[provenance] tracker started: socket=%s id=%s", pt.socketPath, pt.id)

	// Start socket reader goroutine
	pt.wg.Add(1)
	go pt.readLoop()

	// Start inotify watcher (Linux-only; no-op on other platforms)
	pt.inotify.start(pt.watchDirs)

	return nil
}

// provenanceResult holds the three operation arrays.
type provenanceResult struct {
	Reads      []ProvenanceEntry
	Writes     []ProvenanceEntry
	Deletes    []ProvenanceEntry
	Incomplete bool
}

// Stop drains remaining messages, reads the R log file, and cleans up.
func (pt *ProvenanceTracker) Stop() provenanceResult {
	// Signal stop and wait for drain
	close(pt.stopCh)

	// Give hooks a moment to send final datagrams
	if pt.listener != nil {
		// SAFETY: readLoop sets its own drain deadline after stopCh closes.
		_ = pt.listener.SetReadDeadline(time.Now().Add(provenanceDrainTimeout))
	}
	pt.wg.Wait()

	// Close socket
	if pt.listener != nil {
		// SAFETY: the reader already returned, and no other code uses the listener.
		_ = pt.listener.Close()
	}
	// SAFETY: no process reads the socket file after the close, and Start
	// removes a file that stays.
	_ = os.Remove(pt.socketPath)

	// Stop inotify
	pt.inotify.stop()

	// Read R provenance log file
	pt.readRlog()
	// SAFETY: the log is already read, and Start removes a file that stays.
	_ = os.Remove(pt.rlogPath)

	// Build result
	pt.mu.Lock()
	defer pt.mu.Unlock()

	buildList := func(opMap map[string]map[string]bool) []ProvenanceEntry {
		result := make([]ProvenanceEntry, 0, len(opMap))
		for path, layers := range opMap {
			layerList := make([]string, 0, len(layers))
			for l := range layers {
				layerList = append(layerList, l)
			}
			sort.Strings(layerList)
			result = append(result, ProvenanceEntry{Path: path, Layers: layerList})
		}
		sort.Slice(result, func(i, j int) bool {
			return result[i].Path < result[j].Path
		})
		return result
	}

	return provenanceResult{
		Reads:      buildList(pt.ops["read"]),
		Writes:     buildList(pt.ops["write"]),
		Deletes:    buildList(pt.ops["delete"]),
		Incomplete: pt.incomplete,
	}
}

// Env returns the environment variables to inject into child processes.
func (pt *ProvenanceTracker) Env() []string {
	env := []string{
		"PROVENANCE_SOCKET=" + pt.socketPath,
	}

	// PYTHONPATH: prepend /opt/provenance to existing value
	if fileExists(siteCustomizePath) {
		existing := os.Getenv("PYTHONPATH")
		if existing != "" {
			env = append(env, "PYTHONPATH="+siteCustomizeDir+":"+existing)
		} else {
			env = append(env, "PYTHONPATH="+siteCustomizeDir)
		}
	}

	if fileExists(rProfilePath) {
		env = append(env, "R_PROFILE="+rProfilePath)
	}

	if fileExists(ldPreloadPath) {
		env = append(env, "LD_PRELOAD="+ldPreloadPath)
	}

	// Pass watch dirs to hooks for prefix matching
	if len(pt.watchDirs) > 0 {
		env = append(env, "PROVENANCE_DATA_PREFIXES="+strings.Join(pt.watchDirs, ":"))
	}

	return env
}

// ── Socket reader ──────────────────────────────────────────────

func (pt *ProvenanceTracker) readLoop() {
	defer pt.wg.Done()
	buf := make([]byte, provenanceBufSize)
	for {
		select {
		case <-pt.stopCh:
			// Set a fresh deadline — the default branch's SetReadDeadline
			// may have overwritten the one from Stop(), leaving an already-
			// expired deadline that causes ReadFrom to return immediately.
			// SAFETY: SetReadDeadline fails only on a closed listener, and then
			// ReadFrom returns the error that ends the loop.
			_ = pt.listener.SetReadDeadline(time.Now().Add(provenanceDrainTimeout))
			for {
				n, _, err := pt.listener.ReadFrom(buf)
				if err != nil {
					return
				}
				pt.parseDatagram(buf[:n])
			}
		default:
			// SAFETY: SetReadDeadline fails only on a closed listener, and then
			// ReadFrom returns the error that ends the loop.
			_ = pt.listener.SetReadDeadline(time.Now().Add(100 * time.Millisecond))
			n, _, err := pt.listener.ReadFrom(buf)
			if err != nil {
				if ne, ok := errors.AsType[net.Error](err); ok && ne.Timeout() {
					continue
				}
				return
			}
			pt.parseDatagram(buf[:n])
		}
	}
}

func (pt *ProvenanceTracker) parseDatagram(data []byte) bool {
	var dg provenanceDatagram
	if err := json.Unmarshal(data, &dg); err != nil {
		return false
	}
	if dg.Path == "" || dg.Layer == "" {
		return false
	}
	op := dg.Op
	if op == "" {
		op = "read" // backward compat: no op field = read
	}
	pt.recordOp(op, dg.Path, dg.Layer)
	return true
}

// underWatchDir reports whether a cleaned absolute path lies within one of the
// watch dirs. Entries carry a trailing slash, so this also excludes a watch dir
// itself — a read of the mount root is a directory, never an attestable file.
func underWatchDir(path string, dirs []string) bool {
	for _, d := range dirs {
		if strings.HasPrefix(path, d) {
			return true
		}
	}
	return false
}

func (pt *ProvenanceTracker) recordOp(op, path, layer string) {
	// Canonicalize and re-check here, the one point every layer converges on:
	// each hook filters by string prefix on whatever path its caller passed,
	// which need not be canonical. "/{id}/.." literally starts with the watch
	// dir "/{id}/" yet names its parent, so it survives the hook's filter and
	// reaches the host as a tracked read that resolves above the mount root —
	// which the host cannot attest, and fails the step over. Filtering on the
	// cleaned path makes each hook's own check an optimization and this the
	// boundary.
	path = filepath.Clean(path)
	if !underWatchDir(path, pt.watchDirs) {
		// A dropped report never reaches the host, so nothing over there can
		// account for it — this line is the only trace of a hook-filter leak.
		if sandboxLogLevel == logLevelDebug {
			log.Printf("[provenance] dropping out-of-tree report op=%s layer=%s path=%q", op, layer, path)
		}
		return
	}

	pt.mu.Lock()
	defer pt.mu.Unlock()
	opMap := pt.ops[op]
	if opMap == nil {
		opMap = make(map[string]map[string]bool)
		pt.ops[op] = opMap
	}
	if opMap[path] == nil {
		// A read report is a claim of intent, not of consumption. Two layers fire
		// ahead of the call they observe — the Python audit hook runs before the
		// open, R's trace() at call entry over a normalizePath(mustWork = FALSE)
		// name — so a read that fails is reported exactly like one that succeeds.
		// CPython makes that routine rather than exotic: displaying an uncaught
		// traceback whose frame carries a relative co_filename (every Cython frame
		// — pandas' .pxi/.pyx) probes "<entry>/<basename>" for every sys.path entry
		// until one opens, and the entries under the analysis mount become reads of
		// files that were never there. The host cannot tell such a probe from an
		// input and cannot hash it either. Writes and deletes are exempt — a write is
		// reported before the file it creates exists.
		//
		// Probed on first sighting only, which is what keeps a syscall off the hot
		// path: a frame holds one entry per path however many times it is reported,
		// and inotify reports EVERY open of every file in the tree, so a script
		// reading one file in a loop would otherwise pay a stat per iteration. A
		// later report of a path already in the frame cannot add a path to it, so
		// there is nothing a second verdict could decide.
		if op == "read" && !pt.exists(path) {
			if sandboxLogLevel == logLevelDebug {
				log.Printf("[provenance] dropping read report for absent path layer=%s path=%q", layer, path)
			}
			return
		}
		opMap[path] = make(map[string]bool)
	}
	opMap[path][layer] = true
}

// exists reports whether a reported path is present in the container. The
// question it answers is "would the read this reports have succeeded", so it
// follows symlinks exactly as the open would: a link whose target is gone fails
// the open too, and the layer that reported it — firing before the call — could
// not have told that from a name that never existed. Only absence answers false:
// a stat failing any other way — a permission the server lacks and the workload
// had, a mount hiccup — keeps the report rather than losing a real lineage edge
// to a transient error.
func (pt *ProvenanceTracker) exists(path string) bool {
	if pt.pathExists != nil {
		return pt.pathExists(path)
	}
	_, err := os.Stat(path)
	return err == nil || !os.IsNotExist(err)
}

// ── R log file reader ──────────────────────────────────────────

func (pt *ProvenanceTracker) readRlog() {
	// O_NONBLOCK prevents opening a replaced FIFO from hanging; O_NOFOLLOW rejects symlinks.
	f, err := os.OpenFile(pt.rlogPath, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_NOFOLLOW, 0)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			log.Printf("[provenance] skipping R provenance log %q: %v", pt.rlogPath, err)
			pt.mu.Lock()
			pt.incomplete = true
			pt.mu.Unlock()
		}
		return
	}
	defer func() {
		// SAFETY: the file is open only for a read, thus a close loses no data.
		_ = f.Close()
	}()

	info, err := f.Stat()
	if err != nil {
		log.Printf("[provenance] cannot stat R provenance log %q: %v", pt.rlogPath, err)
		pt.mu.Lock()
		pt.incomplete = true
		pt.mu.Unlock()
		return
	}
	if !info.Mode().IsRegular() {
		log.Printf("[provenance] skipping non-regular R provenance log %q (mode %s)", pt.rlogPath, info.Mode())
		pt.mu.Lock()
		pt.incomplete = true
		pt.mu.Unlock()
		return
	}

	limited := &io.LimitedReader{R: f, N: maxRlogBytes + 1}
	reader := bufio.NewReaderSize(limited, provenanceBufSize)
	malformed := 0
	overlong := 0
	for {
		line, isPrefix, err := reader.ReadLine()
		if isPrefix {
			overlong++
			for isPrefix && err == nil {
				_, isPrefix, err = reader.ReadLine()
			}
		} else if len(line) > 0 {
			trimmed := strings.TrimSpace(string(line))
			if trimmed != "" && !pt.parseDatagram([]byte(trimmed)) {
				malformed++
			}
		}
		if err != nil {
			if !errors.Is(err, io.EOF) {
				log.Printf("[provenance] read error in R provenance log %q: %v", pt.rlogPath, err)
				pt.mu.Lock()
				pt.incomplete = true
				pt.mu.Unlock()
			}
			break
		}
	}
	if overlong > 0 || malformed > 0 {
		log.Printf("[provenance] skipped %d overlong and %d malformed lines in R provenance log %q", overlong, malformed, pt.rlogPath)
		pt.mu.Lock()
		pt.incomplete = true
		pt.mu.Unlock()
	}
	if limited.N == 0 {
		log.Printf("[provenance] R provenance log %q exceeded %d bytes; marking incomplete", pt.rlogPath, maxRlogBytes)
		pt.mu.Lock()
		pt.incomplete = true
		pt.mu.Unlock()
	}
}

// ── Inotify watcher interface ──────────────────────────────────
//
// Platform-specific implementations:
//   provenance_inotify_linux.go  — real inotify via golang.org/x/sys/unix
//   provenance_inotify_stub.go   — no-op for non-Linux (macOS dev)

type inotifyWatcher interface {
	start(watchDirs []string)
	stop()
}

// ── Helpers ────────────────────────────────────────────────────

func fileExists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

// provenanceWatchDirs returns the list of directories to watch for file reads.
// Configured via PROVENANCE_WATCH_DIRS env var (comma-separated). Defaults to /data.
func provenanceWatchDirs() []string {
	raw := os.Getenv("PROVENANCE_WATCH_DIRS")
	if raw == "" {
		raw = "/data"
	}
	dirs := strings.Split(raw, ",")
	// Only return directories that exist
	var result []string
	for _, d := range dirs {
		d = strings.TrimSpace(d)
		if d == "" {
			continue
		}
		// Ensure trailing slash for prefix matching
		if !strings.HasSuffix(d, "/") {
			d += "/"
		}
		if info, err := os.Stat(strings.TrimSuffix(d, "/")); err == nil && info.IsDir() { //nolint:gosec // G703: the image sets PROVENANCE_WATCH_DIRS, not a request
			result = append(result, d)
		}
	}
	return result
}

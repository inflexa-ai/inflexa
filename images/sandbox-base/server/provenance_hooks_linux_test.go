//go:build linux

package main

import (
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

// These tests run the real hooks: a command goes through the exec server, and
// the assertion is on the frame that the host gets.

// hookEnv points a command at the hooks of the working tree. In the sandbox
// image the server itself sets the same variables to /opt/provenance, and its
// value wins. Thus a run in the image tests the hooks of that image.
func hookEnv(t *testing.T) map[string]string {
	t.Helper()
	lib := filepath.Join(t.TempDir(), "provtrack.so")
	gcc := exec.Command("gcc", "-shared", "-fPIC", "-pthread", "-o", lib, "../provenance/provtrack.c", "-ldl")
	if out, err := gcc.CombinedOutput(); err != nil {
		t.Fatalf("build the native hook: %v: %s", err, out)
	}
	hooks, err := filepath.Abs("../provenance")
	if err != nil {
		t.Fatalf("resolve the hooks: %v", err)
	}
	return map[string]string{
		"LD_PRELOAD": lib,
		"PYTHONPATH": hooks,
		"R_PROFILE":  filepath.Join(hooks, "Rprofile.site"),
	}
}

// hookTree holds the fixture of one command: `in` is the watched working
// directory, and `out` is a folder that no layer watches.
type hookTree struct{ in, out string }

func newHookTree(t *testing.T) hookTree {
	t.Helper()
	if os.Getuid() == 0 {
		t.Skip("root passes each permission check, thus the refused calls of the fixture succeed")
	}
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatalf("resolve the temp dir: %v", err)
	}
	tree := hookTree{in: filepath.Join(root, "in"), out: filepath.Join(root, "out")}
	for _, dir := range []string{"in/d1", "in/ro", "out/deep"} {
		if err := os.MkdirAll(filepath.Join(root, dir), 0o755); err != nil {
			t.Fatalf("make %s: %v", dir, err)
		}
	}
	for _, file := range []string{
		"in/in.csv", "in/gone.csv", "in/index.html", "in/noperm.csv", "in/d1/z.csv", "in/ro/keep.csv",
		"out/index.html", "out/in.csv", "out/deep/gone.csv",
	} {
		if err := os.WriteFile(filepath.Join(root, file), []byte("gene,count\n"), 0o600); err != nil {
			t.Fatalf("write %s: %v", file, err)
		}
	}
	for link, target := range map[string]string{"link.csv": "in.csv", "dirlink.csv": "d1", "broken.csv": "nowhere"} {
		if err := os.Symlink(target, filepath.Join(tree.in, link)); err != nil {
			t.Fatalf("link %s: %v", link, err)
		}
	}
	for path, mode := range map[string]os.FileMode{"in/noperm.csv": 0, "in/ro/keep.csv": 0o400, "in/ro": 0o500} {
		if err := os.Chmod(filepath.Join(root, path), mode); err != nil {
			t.Fatalf("chmod %s: %v", path, err)
		}
	}
	t.Cleanup(func() {
		if err := os.Chmod(filepath.Join(tree.in, "ro"), 0o700); err != nil {
			t.Errorf("open the read-only folder: %v", err)
		}
	})
	return tree
}

// run gives the frame of one command that starts in tree.in and must end with 0.
func (tree hookTree) run(t *testing.T, command ...string) hookFrame {
	t.Helper()
	t.Setenv("PROVENANCE_WATCH_DIRS", tree.in)
	exe := newTestExecutor(t)
	env := hookEnv(t)
	env["OUT"] = tree.out
	submit(t, exe, map[string]any{"command": command, "execId": "hooks", "cwd": tree.in, "env": env})
	done := completionOf(t, waitForCompletion(t, exe, "hooks", 60*time.Second))
	if done.ExitCode != 0 {
		t.Fatalf("the command ended with %d: %s", done.ExitCode, done.Stderr)
	}
	if done.Provenance == nil || done.Provenance.Disabled {
		t.Fatal("the command has no frame")
	}
	reads := tree.names(t, done.Provenance.Reads)
	// The walks of the server itself open the folders, thus a read of a folder
	// says nothing about the command. Each file of the fixture has an extension.
	maps.DeleteFunc(reads, func(path string, _ []string) bool { return filepath.Ext(path) == "" || path == "." })
	return hookFrame{
		reads:   reads,
		writes:  tree.names(t, done.Provenance.Writes),
		deletes: tree.names(t, done.Provenance.Deletes),
	}
}

// hookFrame holds the layers of each entry of a frame, by the path below hookTree.in.
type hookFrame struct{ reads, writes, deletes map[string][]string }

func (tree hookTree) names(t *testing.T, entries []ProvenanceEntry) map[string][]string {
	t.Helper()
	files := map[string][]string{}
	for _, entry := range entries {
		name, err := filepath.Rel(tree.in, entry.Path)
		if err != nil {
			t.Fatalf("a path outside the watched folder: %v", err)
		}
		files[name] = entry.Layers
	}
	return files
}

func assertFiles(t *testing.T, op string, got map[string][]string, want ...string) {
	t.Helper()
	paths := make([]string, 0, len(got))
	for path := range got {
		paths = append(paths, path)
	}
	slices.Sort(paths)
	slices.Sort(want)
	if !slices.Equal(paths, want) {
		t.Errorf("%s: want %v, got %v", op, want, got)
	}
}

func assertLayer(t *testing.T, op string, got map[string][]string, path, layer string) {
	t.Helper()
	if !slices.Contains(got[path], layer) {
		t.Errorf("%s: want the layer %s on %s, got %v", op, layer, path, got)
	}
}

func python(script string) []string { return []string{"python3", "-c", script} }

func rscript(t *testing.T, script string) []string {
	t.Helper()
	if _, err := exec.LookPath("Rscript"); err != nil {
		t.Skip("no Rscript here: run this test in the sandbox image")
	}
	return []string{"Rscript", "-e", script}
}

// refusedPython runs each call and stops unless each one raises an OSError.
func refusedPython(calls ...string) []string {
	return python("import os\nfor call in (" + strings.Join(calls, ", ") + ",):\n" +
		"  try: call()\n  except OSError: continue\n  raise SystemExit('a call succeeded')")
}

func TestHooks_RemovalOfAFolderOutsideGivesNoDelete(t *testing.T) {
	tree := newHookTree(t)
	frame := tree.run(t, python("import os, shutil; shutil.rmtree(os.environ['OUT'])")...)
	assertFiles(t, "deletes", frame.deletes)
	if _, err := os.Stat(tree.out); !os.IsNotExist(err) {
		t.Fatalf("the command must remove the folder: %v", err)
	}
}

func TestHooks_DeleteWithADirFdHasItsRealPath(t *testing.T) {
	frame := newHookTree(t).run(t, python("import os; os.remove('z.csv', dir_fd=os.open(os.path.abspath('d1'), os.O_RDONLY))")...)
	assertFiles(t, "deletes", frame.deletes, "d1/z.csv")
	assertLayer(t, "deletes", frame.deletes, "d1/z.csv", "python")
}

func TestHooks_AFailedDeleteIsNotReported(t *testing.T) {
	frame := newHookTree(t).run(t, refusedPython(
		"lambda: os.remove('nope.csv')", "lambda: os.remove('ro/keep.csv')", "lambda: os.remove('d1')")...)
	if len(frame.deletes) != 0 {
		t.Errorf("deletes: want none, got %v", frame.deletes)
	}
}

func TestHooks_AFailedDeleteDoesNotHideALaterOne(t *testing.T) {
	t.Run("python", func(t *testing.T) {
		frame := newHookTree(t).run(t, python(
			"import os\ntry: os.remove('t.csv')\nexcept OSError: pass\nopen('t.csv', 'w').close()\nos.remove('t.csv')")...)
		assertLayer(t, "deletes", frame.deletes, "t.csv", "python")
	})
	t.Run("r", func(t *testing.T) {
		command := rscript(t, "p <- file.path(getwd(), 't.csv'); unlink(p); writeLines('x', p); stopifnot(file.remove(p))")
		assertLayer(t, "deletes", newHookTree(t).run(t, command...).deletes, "t.csv", "r")
	})
}

func TestHooks_TheDeleteOfALinkNamesTheLink(t *testing.T) {
	want := []string{"broken.csv", "dirlink.csv", "link.csv"}
	t.Run("python", func(t *testing.T) {
		frame := newHookTree(t).run(t, python("import os\nfor p in ('broken.csv', 'dirlink.csv', 'link.csv'): os.remove(p)")...)
		assertFiles(t, "deletes", frame.deletes, want...)
		for _, path := range want {
			assertLayer(t, "deletes", frame.deletes, path, "python")
		}
	})
	t.Run("r", func(t *testing.T) {
		command := rscript(t, "stopifnot(file.remove(file.path(getwd(), c('broken.csv', 'dirlink.csv', 'link.csv'))))")
		frame := newHookTree(t).run(t, command...)
		assertFiles(t, "deletes", frame.deletes, want...)
		for _, path := range want {
			assertLayer(t, "deletes", frame.deletes, path, "r")
		}
	})
}

func TestHooks_AFailedDeleteOfRIsNotReported(t *testing.T) {
	command := rscript(t, "at <- function(p) file.path(getwd(), p)\n"+
		"stopifnot(!suppressWarnings(file.remove(at('nope.csv'), at('ro/keep.csv'))))\n"+
		"unlink(at('nope2.csv')); unlink(at('d1')); unlink(at('d1/*.csv'))")
	tree := newHookTree(t)
	frame := tree.run(t, command...)
	assertFiles(t, "deletes", frame.deletes, "d1/z.csv")
}

// manyFiles is the count of files that one command writes, reads, and deletes:
// each file is one chance for the server to handle the read after the delete.
const manyFiles = 200

func manyNames() []string {
	names := make([]string, manyFiles)
	for i := range names {
		names[i] = "t" + strconv.Itoa(i) + ".csv"
	}
	return names
}

func assertAllThree(t *testing.T, frame hookFrame) {
	t.Helper()
	for _, name := range manyNames() {
		if frame.reads[name] == nil || frame.writes[name] == nil || frame.deletes[name] == nil {
			t.Fatalf("%s: want a read, a write, and a delete; got %v, %v, %v; %d of %d reads",
				name, frame.reads[name], frame.writes[name], frame.deletes[name], len(frame.reads), manyFiles)
		}
	}
}

func TestHooks_AReadStaysWhenTheSameCommandDeletesTheFile(t *testing.T) {
	count := strconv.Itoa(manyFiles)
	t.Run("python", func(t *testing.T) {
		assertAllThree(t, newHookTree(t).run(t, python("import os\nfor i in range("+count+"):\n"+
			"  p = f't{i}.csv'\n  open(p, 'w').close()\n  open(p).close()\n  os.remove(p)")...))
	})
	t.Run("shell", func(t *testing.T) {
		assertAllThree(t, newHookTree(t).run(t, "sh", "-c",
			"i=0; while [ $i -lt "+count+" ]; do echo x > t$i.csv; cat t$i.csv > /dev/null; rm t$i.csv; i=$((i+1)); done"))
	})
	t.Run("r", func(t *testing.T) {
		command := rscript(t, "for (p in file.path(getwd(), paste0('t', 0:("+count+" - 1), '.csv'))) {\n"+
			"  writeLines('x', p); readLines(p); file.remove(p) }")
		assertAllThree(t, newHookTree(t).run(t, command...))
	})
	t.Run("static binary", func(t *testing.T) {
		t.Setenv("PROVENANCE_TEST_STATIC", "1")
		assertAllThree(t, newHookTree(t).run(t, os.Args[0], "-test.run=^TestHelper_StaticBinary$"))
	})
}

// TestHelper_StaticBinary is the command of the case "static binary". Go does
// its system calls with no libc, thus the native hook does not see them.
func TestHelper_StaticBinary(t *testing.T) {
	if os.Getenv("PROVENANCE_TEST_STATIC") == "" {
		t.Skip("a command of a different test")
	}
	for _, name := range manyNames() {
		if err := os.WriteFile(name, []byte("x"), 0o600); err != nil {
			t.Fatalf("write: %v", err)
		}
		if _, err := os.ReadFile(name); err != nil {
			t.Fatalf("read: %v", err)
		}
		if err := os.Remove(name); err != nil {
			t.Fatalf("remove: %v", err)
		}
	}
}

func TestHooks_AFailedReadIsNotReported(t *testing.T) {
	t.Run("python", func(t *testing.T) {
		frame := newHookTree(t).run(t, refusedPython("lambda: open('nope.csv')", "lambda: open('noperm.csv')",
			"lambda: open('broken.csv')", "lambda: open('ro/keep.csv', 'r+')")...)
		assertFiles(t, "reads", frame.reads)
	})
	t.Run("r", func(t *testing.T) {
		command := rscript(t, "for (p in file.path(getwd(), c('nope.csv', 'noperm.csv', 'broken.csv')))\n"+
			"  stopifnot(inherits(suppressWarnings(try(readLines(p), silent = TRUE)), 'try-error'))")
		assertFiles(t, "reads", newHookTree(t).run(t, command...).reads)
	})
	t.Run("shell", func(t *testing.T) {
		frame := newHookTree(t).run(t, "sh", "-c", "! cat nope.csv && ! cat noperm.csv && ! cat broken.csv")
		assertFiles(t, "reads", frame.reads)
	})
}

func TestHooks_AReadAfterAFailedOneIsReported(t *testing.T) {
	t.Run("python", func(t *testing.T) {
		frame := newHookTree(t).run(t, python("import os\ntry: open('noperm.csv')\nexcept OSError: pass\n"+
			"else: raise SystemExit('a call succeeded')\nos.chmod('noperm.csv', 0o600)\nopen('noperm.csv').close()")...)
		assertLayer(t, "reads", frame.reads, "noperm.csv", "python")
	})
	t.Run("r", func(t *testing.T) {
		command := rscript(t, "p <- file.path(getwd(), 'noperm.csv')\n"+
			"stopifnot(inherits(suppressWarnings(try(readLines(p), silent = TRUE)), 'try-error'))\nSys.chmod(p, '600'); readLines(p)")
		assertLayer(t, "reads", newHookTree(t).run(t, command...).reads, "noperm.csv", "r")
	})
}

func TestHooks_AnOpenForReadAndWriteIsARead(t *testing.T) {
	frame := newHookTree(t).run(t, python("import os\nos.close(os.open(os.path.abspath('in.csv'), os.O_RDWR))")...)
	assertLayer(t, "reads", frame.reads, "in.csv", "inotify")
	assertLayer(t, "writes", frame.writes, "in.csv", "python")
}

func TestHooks_AFailedWriteIsNotReported(t *testing.T) {
	t.Run("python", func(t *testing.T) {
		frame := newHookTree(t).run(t, refusedPython("lambda: open('ro/keep.csv', 'w')", "lambda: open('ro/new.csv', 'w')",
			"lambda: open('nodir/new.csv', 'w')", "lambda: open('in.csv', 'x')", "lambda: open('d1', 'w')",
			"lambda: os.open(os.path.abspath('nope.csv'), os.O_WRONLY)",
			"lambda: os.open(os.path.abspath('in.csv'), os.O_WRONLY | os.O_CREAT | os.O_EXCL)")...)
		assertFiles(t, "writes", frame.writes)
	})
	t.Run("r", func(t *testing.T) {
		command := rscript(t, "for (p in file.path(getwd(), c('ro/keep.csv', 'ro/new.csv', 'nodir/new.csv', 'd1')))\n"+
			"  stopifnot(inherits(suppressWarnings(try(writeLines('x', p), silent = TRUE)), 'try-error'))")
		assertFiles(t, "writes", newHookTree(t).run(t, command...).writes)
	})
}

func TestHooks_AWriteIsReported(t *testing.T) {
	want := []string{"broken.csv", "d1/new.csv", "in.csv"}
	t.Run("python", func(t *testing.T) {
		frame := newHookTree(t).run(t, python("import os\nopen('in.csv', 'a').close()\nopen('broken.csv', 'w').close()\n"+
			"os.close(os.open(os.path.abspath('d1/new.csv'), os.O_RDWR | os.O_CREAT | os.O_EXCL))")...)
		for _, path := range want {
			assertLayer(t, "writes", frame.writes, path, "python")
		}
	})
	t.Run("r", func(t *testing.T) {
		command := rscript(t, "for (p in file.path(getwd(), c('d1/new.csv', 'in.csv', 'broken.csv'))) writeLines('x', p)")
		frame := newHookTree(t).run(t, command...)
		for _, path := range want {
			assertLayer(t, "writes", frame.writes, path, "r")
		}
	})
}

func TestHooks_OsOpenWithADirFdDoesNotNameTheWorkingDirectory(t *testing.T) {
	frame := newHookTree(t).run(t, python("import os\nd = os.open(os.environ['OUT'], os.O_RDONLY)\n"+
		"os.close(os.open('in.csv', os.O_RDONLY, dir_fd=d))\nos.close(os.open('new.csv', os.O_WRONLY | os.O_CREAT, dir_fd=d))")...)
	assertFiles(t, "reads", frame.reads)
	assertFiles(t, "writes", frame.writes)
}

func TestHooks_ARelativeOsOpenIsStillReported(t *testing.T) {
	frame := newHookTree(t).run(t, python("import os\nos.close(os.open('in.csv', os.O_RDONLY))\n"+
		"os.close(os.open('z.csv', os.O_RDONLY, dir_fd=os.open(os.path.abspath('d1'), os.O_RDONLY)))")...)
	assertFiles(t, "reads", frame.reads, "d1/z.csv", "in.csv")
	assertLayer(t, "reads", frame.reads, "in.csv", "preload")
	assertLayer(t, "reads", frame.reads, "d1/z.csv", "preload")
}

// inotify has no watch on a folder that the command itself makes, thus the
// native hook alone sees these reads. One cat opens the files faster than the
// server takes the reports from the socket.
func TestHooks_ABurstOfReadsLosesNoReport(t *testing.T) {
	frame := newHookTree(t).run(t, "sh", "-c", "mkdir new; i=0; while [ $i -lt 1000 ]; do echo x > new/$i.csv; i=$((i+1)); done; "+
		"cat new/*.csv > /dev/null")
	lost := 0
	for i := range 1000 {
		if !slices.Contains(frame.reads["new/"+strconv.Itoa(i)+".csv"], "preload") {
			lost++
		}
	}
	if lost != 0 {
		t.Errorf("the native hook lost %d of 1000 reads", lost)
	}
}

func TestHooks_AFopenForReadAndWriteIsAWrite(t *testing.T) {
	for _, mode := range []string{"r+", "rb+", "r+b"} {
		frame := newHookTree(t).run(t, python("import ctypes\nc = ctypes.CDLL(None)\nc.fopen.restype = ctypes.c_void_p\n"+
			"assert c.fopen(b'in.csv', b'"+mode+"')")...)
		assertLayer(t, "writes", frame.writes, "in.csv", "preload")
	}
}

func TestHooks_AReportThatDidNotGoOutIsSentAgain(t *testing.T) {
	frame := newHookTree(t).run(t, python("import os\ns = os.environ['PROVENANCE_SOCKET']\nos.rename(s, s + '.away')\n"+
		"open('in.csv').close()\nos.rename(s + '.away', s)\nopen('in.csv').close()")...)
	assertLayer(t, "reads", frame.reads, "in.csv", "python")
	assertLayer(t, "reads", frame.reads, "in.csv", "preload")
}

//go:build linux

package main

import (
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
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

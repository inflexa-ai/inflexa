//go:build linux

package main

import (
	"bytes"
	"encoding/binary"
	"log"
	"os"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

func TestInotify_AQueueOverflowIsLoggedOneTime(t *testing.T) {
	var logged bytes.Buffer
	log.SetOutput(&logged)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	pt := newTestTracker()
	pt.id = "exec-1"
	w := &linuxInotifyWatcher{pt: pt, wds: map[int]string{}}

	// The kernel reports the overflow with the watch descriptor -1 and no name.
	event := binary.LittleEndian.AppendUint32(nil, ^uint32(0))
	event = binary.LittleEndian.AppendUint32(event, unix.IN_Q_OVERFLOW)
	event = append(event, make([]byte, 8)...)
	w.parseEvents(append(event, event...))

	if got := strings.Count(logged.String(), "inotify queue overflow: events are lost, id=exec-1"); got != 1 {
		t.Fatalf("want one line for the overflow, got %d in %q", got, logged.String())
	}
}

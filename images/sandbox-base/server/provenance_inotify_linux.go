//go:build linux

package main

import (
	"encoding/binary"
	"log"
	"os"
	"path/filepath"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

const (
	maxInotifyWatches = 1000

	// The kernel drops events when the queue is full, and the usual limit is
	// 16384 events. A loop of opens makes about 2000 events in 1 ms, thus a longer
	// sleep fills the queue. A poll(2) with no sleep keeps the queue empty, but
	// then each open pays for a wake of the reader.
	inotifyIdleSleep  = 2 * time.Millisecond
	inotifyBufferSize = 65536
)

type linuxInotifyWatcher struct {
	pt         *ProvenanceTracker
	fd         int
	wds        map[int]string // watch descriptor → directory path
	overflowed bool
	stopCh     chan struct{}
	wg         sync.WaitGroup
}

func newInotifyWatcher(pt *ProvenanceTracker) inotifyWatcher {
	return &linuxInotifyWatcher{
		pt:     pt,
		fd:     -1,
		wds:    make(map[int]string),
		stopCh: make(chan struct{}),
	}
}

func (w *linuxInotifyWatcher) start(watchDirs []string) {
	if len(watchDirs) == 0 {
		return
	}

	fd, err := unix.InotifyInit1(unix.IN_CLOEXEC | unix.IN_NONBLOCK)
	if err != nil {
		log.Printf("[provenance] inotify init failed: %v", err)
		return
	}
	w.fd = fd

	watchCount := 0
	for _, dir := range watchDirs {
		// Strip trailing slash for Walk
		dirClean := filepath.Clean(dir)
		// SAFETY: the callback returns only nil or SkipDir, thus Walk returns no error.
		_ = filepath.Walk(dirClean, func(path string, info os.FileInfo, err error) error {
			if err != nil || info == nil || !info.IsDir() {
				return nil
			}
			if watchCount >= maxInotifyWatches {
				log.Printf("[provenance] inotify watch limit (%d) reached, skipping deeper dirs", maxInotifyWatches)
				return filepath.SkipDir
			}
			wd, err := unix.InotifyAddWatch(fd, path,
				unix.IN_OPEN|unix.IN_CLOSE_NOWRITE|unix.IN_CREATE|unix.IN_DELETE|unix.IN_MOVED_FROM|unix.IN_MOVED_TO)
			if err != nil {
				return nil
			}
			w.wds[wd] = path
			watchCount++
			return nil
		})
	}

	if watchCount > 0 {
		w.wg.Go(w.readLoop)
	}
}

func (w *linuxInotifyWatcher) readLoop() {
	buf := make([]byte, inotifyBufferSize)
	for {
		select {
		case <-w.stopCh:
			w.drain(buf)
			return
		default:
			n, err := unix.Read(w.fd, buf)
			if err != nil {
				if err == unix.EAGAIN || err == unix.EWOULDBLOCK {
					select {
					case <-w.stopCh:
					case <-time.After(inotifyIdleSleep):
					}
					continue
				}
				return
			}
			w.parseEvents(buf[:n])
		}
	}
}

func (w *linuxInotifyWatcher) drain(buf []byte) {
	deadline := time.Now().Add(provenanceDrainTimeout)
	for time.Now().Before(deadline) {
		n, err := unix.Read(w.fd, buf)
		if err != nil {
			if err == unix.EAGAIN || err == unix.EWOULDBLOCK {
				time.Sleep(10 * time.Millisecond) //nolint:forbidigo // the drain runs after the stop, and the deadline of the loop bounds it
				continue
			}
			return
		}
		w.parseEvents(buf[:n])
	}
}

func (w *linuxInotifyWatcher) parseEvents(buf []byte) {
	offset := 0
	const headerSize = 16 // Wd(4) + Mask(4) + Cookie(4) + Len(4)
	for offset+headerSize <= len(buf) {
		wd := int(int32(binary.LittleEndian.Uint32(buf[offset:]))) //nolint:gosec // G115: the kernel writes wd as a C int, thus the cast restores its sign
		mask := binary.LittleEndian.Uint32(buf[offset+4:])
		nameLen := int(binary.LittleEndian.Uint32(buf[offset+12:]))
		nameStart := offset + headerSize
		nameEnd := nameStart + nameLen
		if nameEnd > len(buf) {
			break
		}

		if mask&unix.IN_Q_OVERFLOW != 0 && !w.overflowed {
			w.overflowed = true
			log.Printf("[provenance] inotify queue overflow: events are lost, id=%s", w.pt.id)
		}

		if nameLen > 0 {
			nameBytes := buf[nameStart:nameEnd]
			idx := 0
			for idx < len(nameBytes) && nameBytes[idx] != 0 {
				idx++
			}
			name := string(nameBytes[:idx])

			if dir, ok := w.wds[wd]; ok {
				fullPath := filepath.Join(dir, name)
				if mask&unix.IN_OPEN != 0 {
					w.pt.recordOpenEvent(fullPath)
				} else {
					w.pt.recordOp(classifyInotifyMask(mask), fullPath, "inotify")
				}
			}
		}

		offset = nameEnd
	}
}

func classifyInotifyMask(mask uint32) string {
	switch {
	case mask&unix.IN_DELETE != 0, mask&unix.IN_MOVED_FROM != 0:
		return "delete"
	case mask&unix.IN_CREATE != 0, mask&unix.IN_MOVED_TO != 0:
		return "write"
	default:
		return "read" // IN_CLOSE_NOWRITE: the descriptor was open for a read alone
	}
}

func (w *linuxInotifyWatcher) stop() {
	close(w.stopCh)
	w.wg.Wait()

	if w.fd >= 0 {
		// The close of the inotify descriptor frees each of its watches.
		// SAFETY: the loop no longer reads the descriptor, and Linux frees it even when close reports an error.
		_ = unix.Close(w.fd)
		w.fd = -1
	}
}

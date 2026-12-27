//go:build linux

package main

import "golang.org/x/sys/unix"

// forbidProcessRead takes the right to read the memory and the /proc files of
// this process from each other process of the same user.
func forbidProcessRead() error {
	return unix.Prctl(unix.PR_SET_DUMPABLE, 0, 0, 0, 0)
}

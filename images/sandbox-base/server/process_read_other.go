//go:build !linux

package main

// forbidProcessRead does nothing off Linux: the sandbox image is Linux only.
func forbidProcessRead() error { return nil }

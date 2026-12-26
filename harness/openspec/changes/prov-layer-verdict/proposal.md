## Why

The exec frame of a step becomes signed evidence. Today it has deletes of files that no command deleted (inflexa#1288), and it loses reads that succeeded when the same command deletes the file (inflexa#1287). The two defects have one cause: the Python hook and the R hook report before the call that they observe, and nothing at that place finds out if the call can succeed. The server guesses later from the file system.

## What Changes

- The Python hook and the R hook ask the kernel, immediately before the observed call, if the call can succeed. They report only then.
- The Python hook resolves a delete with the `dir_fd` of the audit event. It does not report a relative path of `os.open`, because the event does not show its `dir_fd`.
- The R hook reports the delete of a link under the name of the link, and not under the name of its target.
- The server records a read of the Python hook, the R hook, and the native hook without a look at the file.
- inotify also watches `IN_CLOSE_NOWRITE`, which is a finished read. A full event queue of inotify gives a log line.
- The native hook waits a short time for a full socket, and a hook marks a path as reported only after a good send. A mode `rb+` of `fopen` is a write.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `sandbox-provenance-tracking`: which reports a hook sends, and which reports the server keeps.

## Impact

- `images/sandbox-base/provenance/sitecustomize.py`, `images/sandbox-base/provenance/Rprofile.site`, `images/sandbox-base/provenance/provtrack.c`, `images/sandbox-base/server/provenance.go`, `images/sandbox-base/server/provenance_inotify_linux.go`, and the tests of the server.
- No change of the format of a report or of a frame, of the harness, or of prov-kernel. The harness drops a read whose file is absent at the reconcile, and it has no consumer of the deletes of a frame. Thus the PROV document of a step does not change.
- The change reaches a user with the next build of `sandbox-base`.

## MODIFIED Requirements

### Requirement: Python audit hook tracks file I/O via sitecustomize.py

A `sitecustomize.py` file SHALL be installed at `/opt/provenance/sitecustomize.py` in the sandbox container image. When `PYTHONPATH` includes `/opt/provenance`, the hook SHALL be loaded automatically before any user script.

The hook SHALL use `sys.addaudithook()` to intercept `open` audit events for both reads and writes within configured data directory prefixes. It SHALL classify opens by mode: read-mode (`r`, `rb`, or `O_RDONLY`) as `"op": "read"`, write-mode (`w`, `a`, `x`, or `O_WRONLY`/`O_RDWR`/`O_CREAT`) as `"op": "write"`. It SHALL also intercept `os.remove` and `os.unlink` audit events as `"op": "delete"`.

CPython raises an audit event before the call that it names. Thus the hook SHALL ask the kernel at the event if the call can succeed, and SHALL report only then:

- **An open** is reported only if the process has the access that the mode or the flags ask for. An absent path is reported only if the open makes the file and the process can write the folder. A write open of a folder, and an exclusive open of an entry that is there, SHALL NOT be reported.
- **A delete** is reported only if the entry itself is there, the entry is not a folder, and the process can write its folder. A link counts as an entry, also a link to a folder and a link with no target.

A refused path SHALL NOT enter the dedup set, because a later call on it can succeed. A path that is in the dedup set SHALL cost no system call.

The hook SHALL resolve the relative path of a delete against the folder of the `dir_fd` of the event. The `open` event of `os.open` does not carry its `dir_fd`. Thus the hook SHALL NOT report a relative path of `os.open`, and Layer 2 reports that open after the call, under its real folder.

It SHALL report each unique (path, op) pair to the Unix domain socket at `$PROVENANCE_SOCKET` as a JSON datagram: `{"t": <unix_timestamp>, "p": <absolute_path>, "pid": <process_id>, "layer": "python", "op": <operation>}`.

The hook SHALL deduplicate paths within a single process (same file opened multiple times is reported once). The hook SHALL NOT block script execution — socket send failures SHALL be silently ignored.

#### Scenario: Python script reading a CSV with pandas

- **GIVEN** a sandbox container with provenance hooks enabled
- **WHEN** a Python script executes `pandas.read_csv("/data/inputs/counts.csv")`
- **THEN** the provenance socket receives a datagram with `"p": "/data/inputs/counts.csv"` and `"layer": "python"`

#### Scenario: Python script reading multiple files

- **GIVEN** a sandbox container with provenance hooks enabled
- **WHEN** a Python script reads `/data/inputs/a.csv` and `/data/inputs/b.csv`
- **THEN** the provenance socket receives exactly two datagrams, one per file

#### Scenario: Python script re-reading the same file

- **GIVEN** a sandbox container with provenance hooks enabled
- **WHEN** a Python script opens `/data/inputs/counts.csv` twice
- **THEN** the provenance socket receives exactly one datagram for that path

#### Scenario: Python writes are tracked

- **GIVEN** a sandbox container with provenance hooks enabled
- **WHEN** a Python script opens a file for writing (`open("/data/output/result.csv", "w")`)
- **THEN** a datagram is sent with `"op": "write"` for that path

#### Scenario: Python deletes are tracked

- **GIVEN** a sandbox container with provenance hooks enabled
- **WHEN** a Python script calls `os.remove("/data/output/temp.csv")`
- **THEN** a datagram is sent with `"op": "delete"` for that path

#### Scenario: Paths outside data directories are not tracked

- **GIVEN** a sandbox container with provenance hooks enabled
- **WHEN** a Python script opens `/usr/lib/python3/os.py` (stdlib)
- **THEN** no datagram is sent for that path

#### Scenario: Hook survives subprocess.run

- **GIVEN** a sandbox container with provenance hooks enabled
- **WHEN** a Python script spawns `subprocess.run(["python", "child.py"])` and `child.py` reads `/data/inputs/child_input.csv`
- **THEN** the provenance socket receives a datagram for `/data/inputs/child_input.csv`

#### Scenario: python -S skips hook (known limitation)

- **GIVEN** a sandbox container with provenance hooks enabled
- **WHEN** a Python script is invoked with `python -S script.py` (skipping site module)
- **THEN** the audit hook is NOT installed and file reads are NOT reported via Layer 1
- **AND** LD_PRELOAD (Layer 2) still captures the reads if enabled

#### Scenario: A read that fails is not reported

- **GIVEN** a path under a watch dir that does not exist, and a file with no read permission
- **WHEN** a Python script opens each of them for a read, and each open raises
- **THEN** the exec `provenance` frame's `reads` contains neither path

#### Scenario: A write that fails is not reported

- **GIVEN** a file under a watch dir with no write permission
- **WHEN** a Python script opens it for a write, and the open raises
- **THEN** the exec `provenance` frame's `writes` does NOT contain it

#### Scenario: The removal of a folder outside the watch dirs gives no delete

- **GIVEN** a working directory under a watch dir, and a folder outside each watch dir with files in it
- **WHEN** a Python script removes that folder with `shutil.rmtree`, which gives relative names with a `dir_fd`
- **THEN** the exec `provenance` frame's `deletes` is empty

#### Scenario: A delete with a dir_fd has its real path

- **WHEN** a Python script calls `os.remove("z.csv", dir_fd=fd)`, and `fd` is the folder `/data/c/d1` under a watch dir
- **THEN** the frame's `deletes` contains `/data/c/d1/z.csv`, attributed to the Python layer
- **AND** contains no `z.csv` under the working directory

#### Scenario: A delete that fails is not reported

- **WHEN** a Python script calls `os.remove` on an absent path, on a file in a folder that it cannot write, and on a folder, and each call raises
- **THEN** the frame's `deletes` is empty

#### Scenario: The delete of a link to a folder is reported

- **WHEN** a Python script calls `os.remove` on a link whose target is a folder
- **THEN** the frame's `deletes` contains the path of the link

#### Scenario: A relative os.open with a dir_fd does not name the working directory

- **GIVEN** a file `in.csv` in the working directory under a watch dir, and a different `in.csv` in a folder outside
- **WHEN** a Python script calls `os.open("in.csv", os.O_RDONLY, dir_fd=fd)` for the folder outside
- **THEN** the frame's `reads` does NOT contain the `in.csv` of the working directory

### Requirement: R trace hooks track file I/O via Rprofile.site

An `Rprofile.site` file SHALL be installed at `/opt/provenance/Rprofile.site` in the sandbox container image. When the `R_PROFILE` environment variable points to this file, the hooks SHALL be loaded before any user R code.

The profile SHALL use `trace()` to wrap base R and utils file-reading functions (`read.csv`, `readRDS`, `readLines`, `scan`, `load`, `file`) and file-writing functions (`write.csv`, `write.table`, `writeLines`, `saveRDS`, `save`). It SHALL use `setHook(packageEvent(..., "onLoad"), ...)` to wrap package functions at load time. It SHALL also wrap `file.remove` and `unlink` for delete tracking.

Each intercepted operation SHALL report to `$PROVENANCE_SOCKET.rlog` as a JSON line: `{"t": <unix_timestamp>, "p": <absolute_path>, "pid": <process_id>, "layer": "r", "op": <operation>}`. The hook SHALL deduplicate within a process and SHALL NOT block script execution.

A tracer runs at the entry of the traced function, before the call that it names. Thus the hook SHALL report an operation only if the call can succeed at that time, with the same rules as the Python hook: a read of a file that the process can read, a write of a file or into a folder that the process can write, and a delete of an entry that is there, is not a folder, and is in a folder that the process can write. A refused path SHALL NOT enter the dedup set.

The hook SHALL resolve only the folder of a deleted path. `normalizePath` gives the target of a link, but a delete removes the link and leaves the target.

#### Scenario: R script reading a CSV with read.csv

- **GIVEN** a sandbox container with provenance hooks enabled
- **WHEN** an R script executes `read.csv("/data/inputs/counts.csv")`
- **THEN** the exec `provenance` frame has a report with `"p": "/data/inputs/counts.csv"` and `"layer": "r"`

#### Scenario: R script using data.table fread

- **GIVEN** a sandbox container with provenance hooks enabled and `data.table` loaded
- **WHEN** an R script executes `data.table::fread("/data/inputs/large.csv")`
- **THEN** the exec `provenance` frame's `reads` contains `/data/inputs/large.csv`

#### Scenario: R parallel mclapply inherits hooks

- **GIVEN** a sandbox container with provenance hooks enabled
- **WHEN** an R script uses `parallel::mclapply()` and a worker reads `/data/inputs/chunk.csv`
- **THEN** the exec `provenance` frame's `reads` contains `/data/inputs/chunk.csv`

#### Scenario: R operations that fail are not reported

- **WHEN** an R script reads an absent path and a file with no read permission, and calls `file.remove` or `unlink` on an absent path, on a file in a folder that it cannot write, on a folder without `recursive`, and on a glob
- **THEN** the frame's `reads` contains none of the read paths
- **AND** the frame's `deletes` contains only the files that the glob removed

#### Scenario: R removes a link and not its target

- **GIVEN** a link `link.csv` to `in.csv` under a watch dir
- **WHEN** an R script calls `unlink("link.csv")`
- **THEN** the frame's `deletes` contains `link.csv` and does NOT contain `in.csv`

### Requirement: LD_PRELOAD intercepts C-level file operations

A shared library `provtrack.so` SHALL be compiled and installed at `/opt/provenance/provtrack.so` in the sandbox container image. When `LD_PRELOAD=/opt/provenance/provtrack.so` is set for a child process, the library SHALL intercept `open()`, `open64()`, `openat()`, `openat64()`, `fopen()`, `fopen64()`, `unlink()`, and `remove()` calls at the libc level. The `open64`/`openat64` variants are required because arm64 glibc routes file opens through these functions rather than `open`/`openat`.

The library SHALL classify operations: read-mode opens as `"op": "read"`, write-mode opens as `"op": "write"`, and unlink/remove as `"op": "delete"`. It SHALL report to `$PROVENANCE_SOCKET` as a JSON datagram: `{"t": <unix_timestamp>, "p": <absolute_path>, "pid": <process_id>, "layer": "preload", "op": <operation>}`. Socket send failures SHALL be silently ignored.

A mode string of `fopen` that holds a `+` SHALL count as a write, also for `rb+` and `r+b`.

The socket holds few datagrams, thus the library SHALL wait for the server when the socket is full, for a maximum of 100 ms for each report. The library SHALL enter a path into its dedup set only after a good send. The Python hook SHALL obey the same rule for its dedup set.

The library SHALL NOT affect the Go sandbox-server (which is statically linked and does not use libc).

#### Scenario: h5py C-extension file open is captured

- **GIVEN** a sandbox container with LD_PRELOAD enabled
- **WHEN** a Python script opens an HDF5 file via h5py (`h5py.File("/data/inputs/data.h5", "r")`)
- **THEN** the provenance socket receives a datagram with `"p": "/data/inputs/data.h5"` and `"layer": "preload"`

#### Scenario: LD_PRELOAD does not affect sandbox-server

- **GIVEN** the sandbox-server is running (statically linked Go binary)
- **WHEN** `LD_PRELOAD` is set in a child process's environment
- **THEN** the sandbox-server process itself is unaffected (no interception of its own file opens)

#### Scenario: LD_PRELOAD inherited across fork

- **GIVEN** a sandbox container with LD_PRELOAD enabled
- **WHEN** a Python script uses `multiprocessing.Pool` and a worker opens `/data/inputs/worker.csv`
- **THEN** the provenance socket receives a datagram for `/data/inputs/worker.csv`

#### Scenario: A burst of reads in a new folder loses no report

- **GIVEN** a command that makes a folder under a watch dir, which has no inotify watch
- **WHEN** the command writes 1000 files into that folder and reads all of them with one `cat`
- **THEN** the exec `provenance` frame's `reads` contains each file, attributed to the preload layer

#### Scenario: A report that did not go out is sent again

- **GIVEN** an open of a file while the provenance socket is not at its path, so that the send fails
- **WHEN** the same process opens the file again after the socket is back
- **THEN** the exec `provenance` frame's `reads` contains the file, attributed to the Python layer and to the preload layer

### Requirement: inotify provides verification channel for all file operations

The sandbox-server SHALL use inotify to watch configured data directories during command execution for `IN_OPEN`, `IN_CLOSE_NOWRITE`, `IN_CREATE`, `IN_DELETE`, `IN_MOVED_FROM`, and `IN_MOVED_TO` events. Inotify operates as a **verification layer** for reads, writes, and deletes.

`IN_CLOSE_NOWRITE` SHALL count as a finished read: the kernel sends it only for a descriptor that was open for a read alone. `IN_OPEN` does not say if the open was a read or a write. Thus it SHALL count as a read only while its path is present in the container.

The kernel gives the name of a file at the time of the event. Thus a file that a command renames while it reads it SHALL also have a read under its new name.

When the kernel reports a full event queue (`IN_Q_OVERFLOW`), the server SHALL log that events are lost, in each log level.

Since `inotify_add_watch` is per-directory (not recursive), the watcher SHALL walk the data directory tree at startup and add a watch on each subdirectory. If the directory tree is too deep or too large (> 1000 watches), the watcher SHALL log a warning and watch only the top-level directories.

The inotify watcher SHALL be started before the child process is spawned and stopped after the child process exits (with a short drain window for late events). The watcher SHALL use `golang.org/x/sys/unix` raw inotify syscalls (no CGO required).

The data directories to watch SHALL be configurable via the `PROVENANCE_WATCH_DIRS` environment variable (comma-separated list of absolute paths, default: `/data`). In production the harness's `buildMountPlan` sets `PROVENANCE_WATCH_DIRS` to each step's analysis resource mount root (`/{resourceId}`), and the sandbox-server derives the in-container layer prefixes (`PROVENANCE_DATA_PREFIXES`) from those watch dirs.

#### Scenario: inotify detects file open inside gVisor

- **GIVEN** a sandbox container running under gVisor with inotify watcher active on `/data/`
- **WHEN** a script opens `/data/inputs/counts.csv`
- **THEN** the inotify watcher receives an `IN_OPEN` event for `counts.csv`

#### Scenario: inotify watches nested subdirectories

- **GIVEN** a data directory structure `/data/inputs/mount1/subdir/`
- **WHEN** the inotify watcher starts on `/data/`
- **THEN** watches are added on `/data/`, `/data/inputs/`, `/data/inputs/mount1/`, and `/data/inputs/mount1/subdir/`
- **AND** a script opening `/data/inputs/mount1/subdir/file.csv` triggers an `IN_OPEN` event

#### Scenario: inotify detects unreported read

- **GIVEN** a command execution where Layer 1 and Layer 2 reported reads for files A and B
- **WHEN** inotify detected opens for files A, B, and C
- **THEN** the provenance frame includes A and B as confirmed reads, and file C is logged as an untracked read alert

#### Scenario: inotify works under runc

- **GIVEN** a sandbox container running under runc (no gVisor)
- **WHEN** a script opens `/data/inputs/counts.csv`
- **THEN** the inotify watcher receives an `IN_OPEN` event

#### Scenario: A static binary reads a file and deletes it

- **GIVEN** a static binary, which Layer 2 cannot see
- **WHEN** it reads a file under a watch dir, and the same command then deletes the file
- **THEN** the frame's `reads` and `deletes` contain the file

#### Scenario: A full event queue is not silent

- **WHEN** the watcher reads an `IN_Q_OVERFLOW` event
- **THEN** the server logs that inotify lost events of the exec

### Requirement: The sandbox-server activates the in-container layers per command

For each `POST /exec` command, the sandbox-server SHALL inject the provenance
layers into the child process environment when their files are present:
`PYTHONPATH` prepended with `/opt/provenance` (Layer 1 Python), `R_PROFILE`
pointing at `/opt/provenance/Rprofile.site` (Layer 1 R), `LD_PRELOAD` pointing at
`/opt/provenance/provtrack.so` (Layer 2), `PROVENANCE_SOCKET` set to the
per-command socket path, and `PROVENANCE_DATA_PREFIXES` set from the server's
configured watch dirs. After the child exits, the server SHALL drain the socket,
combine the socket reports with the inotify verification channel, and surface the
result as the exec `provenance` frame.

The server SHALL canonicalize every reported path — collapsing `.` and `..`
segments — and SHALL record it only if the canonical path lies **within** a
configured watch dir, at the single point where all layers converge. A watch dir
itself SHALL NOT be recorded: a read of the mount root is a directory, never an
attestable file.

At that same point, the server SHALL record a report of a Python, R, or preload layer without a look at the file system. The layer that sees the call decides if it succeeded: the preload layer reports after the call, and the Python and R hooks ask the kernel immediately before it. A later look at the file cannot decide this. A file that the command deleted after the read is absent, and a file that refused the open is there.

A report of one layer SHALL NOT depend on a report of a different layer. The preload layer can lose a datagram when the socket is full, and it names the target of a relative link. Thus its silence does not show that a read failed.

The one report that the server checks is the `IN_OPEN` of inotify, which can come from a write. The server SHALL drop it as a read when its path is not present, and SHALL log the drop at debug level. Presence follows symlinks, as the open does. Only absence drops a report: a `stat` that fails in a different way SHALL keep it. The server SHALL check a path one time only while the frame has no entry for it.

A failed read is ordinary. To show an uncaught traceback whose frame has a relative `co_filename` (every Cython frame, for example the `.pxi` files of pandas), CPython opens `<entry>/<basename>` for each entry of `sys.path` until one open succeeds. The entries under the analysis mount are then reads of files that were never there. The host cannot tell such a probe from an input, thus the hook that sees it SHALL refuse it.

Each in-container layer filters by string prefix on whatever path its caller
passed, and an absolute path need not be canonical: `/{resourceId}/..` literally
begins with the watch dir `/{resourceId}/` yet names its parent, so it survives
every layer's own filter. The host maps such a path to a location above the
workspace root, where it cannot attest it. The layer filters are therefore an
optimization — they keep a datagram off the socket — and this re-check is the
boundary that decides what a frame may contain. Canonicalization is
**lexical**: resolving symlinks would make the reported path disagree with the
name the workload used, and the layers report names, not inodes.

#### Scenario: Layers are injected for a Python command

- **GIVEN** a sandbox-server with the provenance files installed at `/opt/provenance`
- **WHEN** a command is executed via `POST /exec`
- **THEN** the child process environment carries `PYTHONPATH` including `/opt/provenance`, `R_PROFILE`, `LD_PRELOAD`, `PROVENANCE_SOCKET`, and `PROVENANCE_DATA_PREFIXES`

#### Scenario: Socket reports fold into the exec frame

- **WHEN** a script reads `/{resourceId}/data/inputs/test.csv` via `pandas.read_csv` and the command completes
- **THEN** the exec `provenance` frame's `reads` contains that path
- **AND** does not contain stdlib paths like `/usr/lib/python3/...`

#### Scenario: A read of a path that is not there is not reported

- **GIVEN** a script that dies with an uncaught pandas `KeyError`, so the audit hook sees an open of `<sys.path entry>/hashtable_class_helper.pxi` under the analysis mount — CPython's probe for the Cython frame's source, which never existed there
- **WHEN** the hook sees the probe
- **THEN** the exec `provenance` frame's `reads` does NOT contain that path

#### Scenario: A read of a file that is there survives

- **GIVEN** a layer reporting a read of a file that exists under a watch dir
- **WHEN** the server records the report
- **THEN** the exec `provenance` frame's `reads` contains it

#### Scenario: A read through a broken symlink is not reported

- **GIVEN** an in-tree path that is a symlink whose target no longer exists
- **WHEN** a script opens it for a read, and the open fails
- **THEN** the exec `provenance` frame's `reads` does NOT contain it

#### Scenario: A read through a live symlink survives under the name the workload used

- **GIVEN** a layer reporting a read of an in-tree symlink whose target exists
- **WHEN** the server records the report
- **THEN** the exec `provenance` frame's `reads` contains the link's own path, not the target's

#### Scenario: A write to a path that does not exist yet is reported

- **GIVEN** a layer reporting a write to `/{resourceId}/runs/{run}/{step}/output/de.csv` before the file has been created
- **WHEN** the server records the report
- **THEN** the exec `provenance` frame's `writes` contains that path

#### Scenario: A read of the mount's parent is not reported

- **GIVEN** a watch dir of `/{resourceId}/` and a layer reporting a read of `/{resourceId}/..` (the container root, which the workload may legitimately open)
- **WHEN** the server records the report
- **THEN** the canonical path is `/`, which lies outside every watch dir, and the exec `provenance` frame does NOT contain it

#### Scenario: A traversal out of the tree is not reported

- **GIVEN** a layer reporting a read of `/{resourceId}/../../../etc/passwd`
- **WHEN** the server records the report
- **THEN** the canonical path is `/etc/passwd`, which lies outside every watch dir, and the exec `provenance` frame does NOT contain it

#### Scenario: A non-canonical in-tree path folds onto its canonical name

- **GIVEN** R's `normalizePath(mustWork = FALSE)` reporting a write to `/{resourceId}/runs/r1/T3S1/scripts/../output/enrich.csv` (it leaves `..` intact whenever a component does not exist yet — the common case for a new output file), and the inotify layer reporting `/{resourceId}/runs/r1/T3S1/output/enrich.csv`
- **WHEN** the server records both reports
- **THEN** the frame carries ONE entry, under the canonical path, attributed to both layers

#### Scenario: A read stays when the same command deletes the file

- **WHEN** a command writes a file, reads it, and deletes it, and the server handles the reports after the delete
- **THEN** in each run the frame's `reads`, `writes`, and `deletes` contain the file

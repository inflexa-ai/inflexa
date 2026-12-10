# Design

## Context

`inflexa setup` is a `machine` command: it writes the config and the stack files with no server. A live server boots from the same files. The setup routes and `PATCH /api/v1/settings` refuse a change in `starting` (inflexa#1009), but the wizard is a different process, thus a flag in the server cannot hold it.

## Decisions

- **A marker and a phase read, each before the read of the other side.** The run writes its marker, then reads the phase. A boot sets `starting`, then its gate reads the marker before its first await (`boot.ts` calls the gate in the same synchronous step as the phase change). If the run reads a phase other than `starting`, the boot that comes after that read finds the marker. If the gate reads no marker, the run that comes after it reads `starting`. Thus at least one side sees the other. A check before each write of the wizard was rejected: it touches about eight write sites, and each HTTP read before a write leaves a window.
- **The marker is an instance lock.** `lib/lock.ts` already gives an O_EXCL lock file with the pid, the machine id, and the start token of the holder, a reclaim of a dead holder, and a read-only probe (`instanceLockHolder`). The key is `setup-run`.
- **A reused pid.** The record holds the start token of the process: on Linux the boot id and the start tick, on macOS the start time from `ps`. A pid that names a process with a different start reads as dead (`isProcessAlive`). A pid after a reboot has a different boot id or start time. The doubt cases keep the holder alive, as for each lock: a record of a different machine, EPERM, and a start that cannot be read now. The person can then remove the file in the locks folder.
- **The new step `terminal_setup`, first in the order.** The run can change each other step, thus it comes first. A new member of `SetupStepId` changes the wire contract, thus `API_VERSION` goes to 7.
- **The server boots when the run ends.** A watch (`watchSetupRun`, each 2 s) starts a boot attempt when the phase is `setup_required` with `terminal_setup`, and no live run holds the marker. A run that a kill ended leaves a dead marker, which reads as no run. Thus no exit of the run leaves the server in `terminal_setup`. The registry also asks a waiting server to boot after a setup that succeeds (`bootServerAfterUp`), which the watch does not replace.
- **What stops the run.** A server in `starting` and a live server that does not answer (its phase is not known). A lookup error lets the run continue: the marker still holds each boot that starts later. A second live run holds the marker, thus a second run stops.
- **Each exit removes the marker.** The `setup` action releases it in a `finally`. A failure and a cancel of a prompt call `process.exit`, and the exit hook of `src/index.ts` releases each held lock. The default SIGINT ends the process with no exit hook, thus the run installs a SIGINT handler that exits with 130 until the release. A SIGKILL leaves the file, and the gate reads it as no run.
- **The text of the step.** The server gives no text for a step to a GUI. The JSDoc of `terminal_setup` states that no action of a client ends the step, thus a GUI text names the run and does not tell a person to run a command. The 503 message and the TUI are terminal surfaces, and they name `inflexa setup`.

## Risks

- A lock file that cannot be written lets the run continue with no marker (`acquireInstanceLock` fails open). The run then has only its phase read.
- On macOS, the gate and the watch spawn `ps` to read the start of a live holder. This occurs only while a marker exists.
- The locks folder is shared by the build channels of one data home, thus a run of one channel holds the boot of a server of the other channel.

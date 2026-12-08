# Design

## Context

`Launcher.run` in `cli/launcher/macos/Sources/LauncherCore/Launcher.swift` starts each child with Foundation `Process`. Foundation reaps the child on a thread of its own, and `Process.terminate()` sends SIGTERM by pid. Between the reap and the signal, macOS can give the pid to a different process of the user. The archived design of `macos-app-owns-server` accepted this risk, and for the same reason the app sent no SIGKILL. See proposal.md for the other two defects.

A pid stays reserved until its parent collects the exit status. An ended child that the parent did not reap is a zombie: `kill` on it returns 0 and does nothing. A probe on macOS 26 shows this. Thus a signal is safe when the thread that sends it knows that the reap did not occur.

## Goals / Non-Goals

**Goals:**
- A signal of the app never reaches a pid that the app reaped.
- A child that ignores SIGTERM ends with SIGKILL after the grace.
- The wait for the exit wakes at the exit, with no poll interval.

**Non-Goals:**
- Signals to the grandchildren of a child. The app signals the child only, as before.
- A change of the limits, of the progress lines, or of the log file.

## Decisions

### The app spawns the child and owns its reap

`run` calls `posix_spawn` with these attributes:
- `POSIX_SPAWN_CLOEXEC_DEFAULT`, so that the child gets only stdin, stdout, and stderr. `Process` gives the same set.
- `POSIX_SPAWN_SETSIGMASK` with an empty mask, and `POSIX_SPAWN_SETSIGDEF` with each signal, so that an ignored signal of the app is not ignored in the child.
- `POSIX_SPAWN_SETPGROUP` with the group 0, so that the child leads a process group of its own. A probe shows that `Process` does the same.
- File actions: stdin from `/dev/null`, stdout to the writer of the log, stderr to the writer or to `/dev/null`.
- argv: the executable path, then the arguments. envp: the environment of the app, merged with the environment of the call, then `PATH` and `INFLEXA_NO_UPDATE_NOTIFIER=1`, as for `Process`.

A spawn error writes `strerror` of the code into the log, as the error text of `Process.run()` did. Thus a file that the kernel refuses still shows "Exec format error".

### One thread waits, reaps, and signals

A small type holds the pid, a kqueue, and the exit status. The thread that runs the child registers `EVFILT_PROC` with `NOTE_EXIT` for the pid. Registration on a child that exited and that the app did not reap gives ESRCH, and the type takes that as the exit. Each other registration error leaves no report of the exit. Then the type sends SIGKILL, reaps the child on a thread of its own, and throws. The log gets "<executable>: <strerror>". The run thread waits on the kqueue in steps of 0.25 s, and sends the progress line at each step, as before. An exit event wakes it at once. Then the same thread calls `waitpid`, which returns at once for the zombie.

The same thread sends each signal, and only before the reap. Thus each `kill` occurs while the pid is still reserved, with no lock. A stop of the child gives no exit event, and SIGKILL ends a stopped child.

Alternatives:
- `waitpid(WNOHANG)` on the run thread at each step. But an exit shows up to 0.25 s late, at each child of each open. A shorter step costs more wakeups for the same result.
- A reaper thread that blocks in `waitid(P_PID, pid, WEXITED | WNOWAIT)`, then reaps under a lock that `signal` also takes. On Darwin, `waitid` also returns for a stopped child. The thread then blocks in `waitpid` under the lock, and `signal` waits on the lock with no limit. The Go runtime does not use `waitid` on Darwin for the same reason (golang/go#19314).
- A blocking `waitpid` on a reaper thread with no `WNOWAIT`. The reap then occurs before a signal that the run thread sends, and the race of `Process` comes back.

### SIGKILL after the grace

After the limit, the run thread sends SIGTERM and waits the grace. When no exit came, it sends SIGKILL and waits one more grace. Then `run` returns nil, also when no exit came. When the type goes away before the reap, a thread of its own reaps the child when it ends, thus the app leaves no zombie. The app sends that child no more signals, thus that reap needs no guard. A child that SIGKILL does not end in 2 s waits in the kernel, and the app cannot do more.

### The exit status

A child that exits gives its status. A child that a signal ends gives nil, as a child past its limit does. Each caller compares the result with 0 only.

### describeInstall

`describeInstall` writes the path through `printable()` of `cli/src/lib/env.ts`. The install channel is one of four fixed words, thus it stays as it is.

### The second Quit

`applicationShouldTerminate` returns `.terminateCancel` for a second Quit while the first waits on `.terminateLater`. AppKit is not open source, and no unit test reaches the delegate. Thus a manual run of the built app on macOS 26 gives the result. The app ran with a fake `inflexa` whose `server stop --drain` sleeps 6 s, and with a log line in the delegate. During the stop, the run sent:
- a Quit Apple Event (`NSRunningApplication.terminate()`, the same event as Quit in the Dock menu)
- a Cmd-Q key event to the frontmost app.

Neither reached the delegate. In each run the app ran one stop, then `inflexa down`, and ended with status 0 after them. Thus the delegate does not change.

A direct call of `NSApp.terminate(nil)` during the stop ends the app at once, with no second call of the delegate. No code of the app makes that call: Quit in the menu and in the Dock reaches the app only through the paths above.

## Risks / Trade-offs

- [A child that SIGKILL does not end] → Its reap occurs on a thread of its own, which lives until the child ends.
- [The app signals the child only] → A grandchild that the child started, for example a server of `inflexa gui`, does not get the signal. This is the same as before.
- [The archived design text of the risk] → The issue names that text. Thus the risk bullets of the archived `macos-app-owns-server` design change to the new rule.

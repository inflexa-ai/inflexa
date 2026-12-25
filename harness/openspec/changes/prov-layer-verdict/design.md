## Context

The exec frame gets reports from the Python hook, the R hook, the native hook, and inotify. The Python hook and the R hook report before the call that they observe. The server decides later, with a `stat` in `recordOp`, if a reported read was possible. That `stat` gives two wrong answers: a file that the command deleted after the read looks like a read that failed, and a file with no permission looks like a read that succeeded. No layer decides if a delete was possible. Refer to `proposal.md` for the reason.

## Goals / Non-Goals

**Goals:** a read that succeeded stays, also when the command deletes the file. A read or a write that failed stays out, and a delete is in the frame only for a file that the command deleted, under its correct path. The hooks know a failure that `access` and `lstat` show. Decision 5 and the concurrency table name the exceptions.

**Non-Goals:** a change of the PROV document (the harness drops a read whose file is absent at the reconcile, and reads no deletes), the format of a record, the harness, prov-kernel, the false inotify read of a file that is only written, the read of the R layer for `file(path, "w")` on a file that is there.

## Decisions

1. **The layer that sees the call decides, and the server believes it.** The native hook reports after the call, thus it has the answer. The Python hook and the R hook report before the call, thus they ask the kernel in the same process, immediately before the call, if the call can succeed.
2. **No layer confirms a report of a different layer.** The native hook reports after the call, but a report can still get lost, and it reports a relative symlink under the name of its target. Thus a confirmation by it loses true reads. A static binary does not load it. A write or a delete of the same path as the proof was rejected: a command can look for an absent file, write it, and delete it.
3. **inotify gives a finished read with `IN_CLOSE_NOWRITE`.** Only this layer sees a static binary. `IN_OPEN` does not say if the open was a read or a write, thus it stays a claim that the server checks for presence, as today. `IN_CLOSE_NOWRITE` alone was rejected: a database that sqlite opens for read and write gives only `IN_OPEN` as its read. A known limit stays: a static binary that opens a file for read and write, before the same command deletes the file, can lose that read.
4. **The Python hook does not report a relative path of `os.open`.** The audit event `open` has no `dir_fd`, thus the hook cannot know the folder. The native hook reports the same open after the call, with the folder.
5. **A hook asks `access`, and does not try the call.** An open of its own would change the state of a FIFO and would report itself. The real call comes immediately after, in the same thread. An error that `access` does not know (a full disk, `EMFILE`, the sticky bit of a folder of a different user) still gives a report of a call that failed.
6. **The native hook waits for the server, at most 100 ms for each report.** The socket holds 10 datagrams (`net.unix.max_dgram_qlen`), and `MSG_DONTWAIT` lost up to 80% of the reports in a burst of 3000 reads. In a folder that the command itself makes, inotify has no watch, thus nothing hid the loss. A hook marks a path as reported only after a good send. When the server is gone, the send fails at once.
7. **The reader of inotify sleeps 2 ms and reads 64 KiB.** With the close event, 10 ms and 4 KiB let the queue grow to 37491 events in a loop of 100000 opens. The usual limit is 16384. Now the peak is 13800, and before this change it was 20257 to 23964. A `poll` with no sleep was rejected: the peak was 734, but each open then pays for a wake of the reader (5.5 us against 4.0 us).

## Risks / Trade-offs

- [An `IN_CLOSE_NOWRITE` for each read doubles the events of inotify] → Decision 7. Many static loops at the same time can still fill the queue, as before. The log then says that events are lost.
- [The R tests need `Rscript`, which the CI runner does not have] → They skip there, and run in the image.

## Responsibility map

| Rule | Enforced at | Test | Findings |
| --- | --- | --- | --- |
| P1 Python reports an open, for a read or a write, only if the process has the access that the open asks for at the event | `sitecustomize.py:55`, `:101` | `TestHooks_AFailedReadIsNotReported/python`, `TestHooks_AFailedWriteIsNotReported/python`, `TestHooks_AWriteIsReported/python` | |
| P2 Python does not report a relative path of `os.open` | `sitecustomize.py:113` | `TestHooks_OsOpenWithADirFdDoesNotNameTheWorkingDirectory`, `TestHooks_ARelativeOsOpenIsStillReported` | |
| P3 Python resolves a delete with the `dir_fd` of the event | `sitecustomize.py:133` | `TestHooks_RemovalOfAFolderOutsideGivesNoDelete`, `TestHooks_DeleteWithADirFdHasItsRealPath` | |
| P4 Python and R report a delete only for an entry that is there, is not a folder, and is in a folder that the process can write. A link is an entry (lstat) | `sitecustomize.py:68`, `Rprofile.site:39` | `TestHooks_AFailedDeleteIsNotReported`, `TestHooks_AFailedDeleteOfRIsNotReported`, `TestHooks_TheDeleteOfALinkNamesTheLink` | |
| P5 A refused path does not enter the dedup set, thus a later call on it is reported | `sitecustomize.py:85`, `Rprofile.site:56` | `TestHooks_AReadAfterAFailedOneIsReported`, `TestHooks_AFailedDeleteDoesNotHideALaterOne` | |
| P6 R reports a read or a write only if the process can do it at the call | `Rprofile.site:34` | `TestHooks_AFailedReadIsNotReported/r`, `TestHooks_AFailedWriteIsNotReported/r`, `TestHooks_AWriteIsReported/r` | |
| P7 R reports a delete of a link under the name of the link, never of its target | `Rprofile.site:48` | `TestHooks_TheDeleteOfALinkNamesTheLink/r` | |
| P8 The server records a Python, R, or native read, and does not look at the file | `provenance.go:296` | `TestHooks_AReadStaysWhenTheSameCommandDeletesTheFile`, `TestRecordOp_KeepsReadOfADeletedFile` | |
| P9 The server records a closed read of inotify and does not look at the file. It checks an `IN_OPEN` for presence | `provenance.go:342`, `provenance_inotify_linux.go:71` | `TestHooks_AReadStaysWhenTheSameCommandDeletesTheFile/static binary`, `TestHooks_AnOpenForReadAndWriteIsARead`, `TestRecordOpenEvent_*` | |
| P10 A path that a layer reported already costs no new system call, up to the cap of the dedup set | `sitecustomize.py:85`, `provenance.go:344` | `TestRecordOpenEvent_ProbesOnlyANewPath`. For the hook a count with `strace`: 1000 more opens give 5000 more calls, before and after | |
| P12 A full event queue of inotify gives a log line in each log level | `provenance_inotify_linux.go:138` | `TestInotify_AQueueOverflowIsLoggedOneTime` | |
| P13 A burst of opens loses no report of the native hook | `provtrack.c:187` | `TestHooks_ABurstOfReadsLosesNoReport` | |
| P14 A hook marks a path as reported only after a good send | `sitecustomize.py:87`, `provtrack.c:200` | `TestHooks_AReportThatDidNotGoOutIsSentAgain` | |
| P11 The format of a report and of a frame does not change | unchanged | present suite | |

Copies of state:

| Copy | Key | Writer | Invalidation | Maximum staleness |
| --- | --- | --- | --- | --- |
| dedup set of a hook | path and operation | the hook of that process | end of the process | none: an entry only says that a report went out |

Concurrency:

| Pair | Result |
| --- | --- |
| The hook asks, then a different process deletes the file, then the open fails | A false read. The window is some microseconds, and the two processes must race on one file. Accepted. |
| The hook asks and gets no, then a different process makes the file, then the open succeeds | The Python or R layer has no read. The native hook and inotify report it. |
| The server handles a report after the delete of the file | The read stays (P8, P9). |
| A command renames a file while it reads it | A known limit: inotify also gives a read of the new name, because the kernel gives the name at the close. The bytes are the same. |

Questions for the user: does the path filter of `sandbox-server.yml` also get `images/sandbox-base/provenance/**`? The filter does not change before the answer.

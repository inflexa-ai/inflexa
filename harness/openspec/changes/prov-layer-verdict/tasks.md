## 1. Correct deletes (inflexa#1288)

- [x] 1.1 Tests that run the real hooks through the exec server: `shutil.rmtree` outside the watch dirs, a delete with a `dir_fd`, a failed delete, a link to a folder, and the same cases in R. Show that they fail.
- [x] 1.2 `sitecustomize.py`: the path of a delete from its `dir_fd`, and the check of a delete (P3, P4, P5).
- [x] 1.3 `Rprofile.site`: the check of a delete, and the name of a link (P4, P7).
- [x] 1.4 The check of the native hook and of inotify for the same defect, into the pull request.

## 2. Correct reads (inflexa#1287)

- [x] 2.1 Tests that run the real hooks through the exec server: a write, a read, and a delete in one command, many times, for Python, R, a shell, and a static binary. A read and a write that fail. A relative `os.open` with a `dir_fd`. Show that they fail.
- [x] 2.2 `sitecustomize.py`: the check of an open, and no report of a relative `os.open` (P1, P2, P5, P10).
- [x] 2.3 `Rprofile.site`: the check of a read and of a write (P6).
- [x] 2.4 `provenance.go`: no look at the file for a report of a hook (P8).
- [x] 2.5 `provenance_inotify_linux.go`: `IN_CLOSE_NOWRITE` (P9), and a log line for `IN_Q_OVERFLOW` (P12).

## 3. Proof

- [x] 3.1 The corpus of `scripts/provenance-bench/`, before and after, compared by case, layer, and operation.
- [x] 3.2 The depth of the queue of inotify in a burst, and the cost of an open of a known path, before and after.
- [x] 3.3 The burst loss of the native hook: measure the smallest repair. Under about 30 lines and with the same cost for each open, it is a third commit. Else it becomes an issue text.

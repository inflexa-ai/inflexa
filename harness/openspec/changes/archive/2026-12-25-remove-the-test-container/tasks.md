# Tasks

- [x] 1.1 The red proof: with a ryuk image whose `RYUK_REQUEST_TIMEOUT` is 1 ms, a run on main ends, ryuk exits with 1, and `docker ps` still lists the container of that session
- [x] 1.2 `removeAtProcessEnd`, with a test for the end of a run, a failure under `--bail`, a kill, a Ctrl-C, and an error of Docker
- [x] 1.3 The container fallback uses it, and `stopTestContainer` goes
- [x] 1.4 The comments and `CLAUDE.md` name the two ways
- [x] 1.5 The green proof with real containers: a pass, a `--bail`, and a SIGKILL

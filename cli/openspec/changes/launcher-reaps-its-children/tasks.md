# Tasks

## 1. The child with its own reap

- [x] 1.1 Write the failing Swift tests first: a child that ignores SIGTERM ends after the grace, and a hung `inflexa gui` that ignores SIGTERM does not run after the dialog. Make sure that each test fails on the head before the change.
- [x] 1.2 Replace `Process` in `run` of `Launcher.swift` with `posix_spawn`, a kqueue that reports the exit to the thread that waits, reaps, and signals the child, SIGTERM at the limit, and SIGKILL after the grace. Change the docs of `Limits.grace` and `run` to state the SIGKILL, and that a child that a signal ends gives nil. Make sure that `swift test --package-path cli/launcher/macos` passes.
- [x] 1.3 Add a test of a child that stops itself: the app still ends it after the grace. Make sure that it fails on the design with a reaper thread and `waitid`.
- [x] 1.4 Add a unit test of the scenario "A child ends at its limit": after the reap, `signal(_:)` of the child type returns false and calls no `kill`. Make sure that `swift test` passes.

## 2. describeInstall

- [x] 2.1 Write the failing test: `describeInstall` of a path with an escape character and a newline gives the quoted form with no raw control character. Change the tests that expect a raw binary path (`src/client/test/server.test.ts`, `src/client/commands/test/server.test.ts`). Make sure that each fails on the head.
- [x] 2.2 Use `printable()` for the path in `describeInstall`. Make sure that the tests of 2.1 pass, and that `bun run typecheck` and `bun run lint` pass.

## 3. The second Quit

- [x] 3.1 Build the app, and run it with a fake `inflexa` whose `server stop --drain` sleeps. Send a Quit, then a Quit Apple Event and a Cmd-Q while the stop runs. Make sure that the app runs one stop, ends only after the stop and `inflexa down`, and ends. Record the run in the design and in the pull request description.
- [x] 3.2 Change the risk text of the signals in the archived `macos-app-owns-server` design to the new rule. Make sure that `openspec validate --strict` of this change passes.

## 4. The spec

- [x] 4.1 Make sure that `openspec validate launcher-reaps-its-children --strict` passes.

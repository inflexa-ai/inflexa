# Proposal

## Why

The macOS app starts each child with Foundation `Process`, which reaps the child on its own thread. Thus the SIGTERM after a time limit can reach a pid that macOS gave to a different process. For the same reason, the app sends no SIGKILL, and a child that ignores SIGTERM stays behind (issue #983). Two other defects of #977 stay open: `describeInstall` prints the path of the discovery file without escapes, and the result of a second Quit during the stop is not known.

## What Changes

- The app starts each child with `posix_spawn` and reaps it itself. It sends a signal only to a child that it did not reap yet.
- After the limit of a child, the app sends SIGTERM. When the child still runs after the grace, the app sends SIGKILL. The app continues at most one more grace later.
- `describeInstall` prints the path of a binary through `printable()`.
- A second Quit while the stop runs starts no second stop, and the app ends after the first stop. A recorded manual run of the built app shows it, and the delegate does not change.

## Capabilities

### New Capabilities

### Modified Capabilities
- `macos-launcher`: the requirement "The app owns the server while it runs" gets SIGKILL after the grace, and the rule that the app signals only a child that it did not reap. It gets the scenarios "A child ignores SIGTERM", "A child ends at its limit", and "A second Quit during the stop".
- `local-server`: the requirement "The discovery file names the running server" gets the escape rule for each path of a binary that a client prints.

## Impact

- `cli/launcher/macos/Sources/LauncherCore/Launcher.swift`: `run` and a new child type, which waits for the exit through a kqueue and reaps the child itself.
- `cli/launcher/macos/Tests/LauncherCoreTests/LauncherTests.swift`: the test of a login shell that ignores SIGTERM expects its end. New tests cover `inflexa gui` that ignores SIGTERM or stops itself, and the child type. The error texts of a child that cannot start become exact.
- `cli/src/client/server.ts`: `describeInstall`, and the tests that print a binary path.
- `cli/openspec/changes/archive/2026-12-07-macos-app-owns-server/design.md`: the risk text of the signals agrees with the new code, as the issue asks.
- No new dependency. No change to the install channels or the CLI commands.

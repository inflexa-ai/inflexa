# Design

## Context

See proposal.md for the reason. The facts that shape the approach, on main `967688b36`:

- The server is detached and has no supervisor. `POST /api/v1/server/restart` starts a successor with `--after-pid` (`src/server/serve.ts:314-328`), and the successor runs `process.execPath` (`src/lib/self_invocation.ts:13-15`).
- Measured: under Bun 1.4.2, `process.execPath` of a compiled binary that runs through the Homebrew `bin/` link is the resolved Cellar path. After `brew upgrade`, a successor from `execPath` runs the old keg, or fails after `brew cleanup`. `<prefix>/opt/inflexa` links to the current keg.
- Measured: the Homebrew tap of this Mac holds formula 0.29.4 while the release is 0.29.5. `brew upgrade` refreshes a tap only after `HOMEBREW_AUTO_UPDATE_SECS` (24 h by default).
- The launcher sets `INFLEXA_NO_UPDATE_NOTIFIER=1` for each child, the server too (`Launcher.swift:239-240`).
- The license gate owns each question to Nexus. `ask()` deletes a refused key and clears `confirmedAt` (`gate.ts:204-233`). Only `dailyCheck` applies a lost license to the served GUI (`gate.ts:470-506`).
- `installBundle` deletes each other folder of `<data>/gui/`, the served folder too (`bundle.ts:105`, `bundle.ts:200-205`).
- `/gui/` gives 404 for an absent hashed asset (`routes/gui.ts:561`). Thus a kept folder alone does not help an open tab: the route must read it.
- `applyUpdate` renames over the binary and keeps nothing on POSIX (`apply.ts:80-95`). The binary is about 163 MB.
- `inflexa --version` runs the release read of the notice unless `INFLEXA_NO_UPDATE_NOTIFIER` is set (`src/index.ts:89`).

## Goals / Non-Goals

**Goals:**
- The contract routes of inflexa#1036, a check each 30 minutes while a browser session exists, and one apply that gets the latest CLI and the latest bundle.
- No change before each part is downloaded and verified. A served folder is never deleted by an update.
- A restart that runs the new binary for each install method.

**Non-Goals:**
- An update of the launcher app, update channels, a compatibility check between the CLI and the bundle.
- A `.prev` for Homebrew or npm: the manager owns the file.
- A rollback of a bundle after it is served.

## Decisions

### D1. One update service in the update module, with the restart and the gate given to it

`src/modules/update/service.ts` holds the state of the last check and the state of the apply. `buildApp` makes it with the gate of the license module, the browser sessions, and `lifecycle.requestRestart("drain")`. The routes in `src/server/routes/updates.ts` only read and call it. The wire types are in `src/api/updates.ts`. A module must not import `src/server/`, thus the restart is a function in its options.

Alternative: put the state into the license gate. Rejected: the gate owns the license and the served bundle, not the CLI release.

### D2. The bundle part of the check is a license question of the gate

The gate gets `recheck()`: the body of `dailyCheck` without the 24-hour condition. It asks through the one `ask()`, applies the outcome as the daily question does, and gives the `bundleVersion` of a licensed answer. `dailyCheck` keeps its session and day conditions and calls `recheck()`. A check while no bundle is served, or while an activation runs, asks nothing and gives `null`.

Alternative: call `checkLicense` beside the gate and read only `bundleVersion`. Rejected: the 401 path deletes the key, and a second path would ignore a lost seat while it resets nothing.

Consequence: while a session exists, the license question runs each 30 minutes, and a lost seat ends the GUI within 30 minutes. The Nexus issue sized its rate limit for this.

### D3. The timer starts at the first request to an update route

The service starts its timer at the first request, as the gate starts its timer at the first activation (`gate.ts:367`). The timer looks each minute, and checks when a session exists and the last check is 30 minutes old or absent. The first look runs at once. Thus a successor checks at the first read of the tab, and the check obeys a sleep of the machine. `buildApp` in a test starts no timer.

### D4. Two phases for each part: stage, then commit

- The bundle: `gate.stageLatestBundle()` asks the bundle route, and installs the offer into `<data>/gui/<version>/` with `installBundle(..., keep: [served version])`. It gives `null` when the offer is the served version. It applies no license outcome: an answer that is not an offer fails the apply, and the update check stays the one owner of the license state (R16). The staged bundle has `serve()` (record, root switch, previous root) and `discard()` (removes a folder that this stage made).
- The CLI: `stage(version)` gives a staged install. `install.sh`: download, SHA-256 against `SHA256SUMS`, and `chmod` to `.inflexa.update.<pid>` beside the binary. Homebrew and npm: the command, and nothing on disk.
- The order of the apply: stage the bundle, stage the CLI, install the CLI and run `--version`, then the restart, then `serve()` the bundle. A failure before the CLI install changes nothing. A failure of the CLI install, of its `--version` run, or of the start of the successor puts back `.prev` (`install.sh`) and discards the bundle.
- `requestRestart` starts the successor and gives at once. The stop waits for a turn of the event loop (`lifecycle.ts:97`), thus the synchronous `serve()` after it writes the record before the exit, and the successor reads the new bundle.

Alternative: install the bundle first and roll it back after a CLI failure. Rejected: the tab can reload into the new bundle and back.

### D5. The swap keeps `.prev` with a hard link on POSIX

`swapBinary` removes an old `.prev`, links the binary to `<binary>.prev`, and renames the staged file over the binary. Thus the path names a binary at each moment, and no 163 MB copy runs. Windows refuses a delete of a running binary but permits a rename, thus there the binary moves to `.prev` and the staged file takes its name. `.prev` takes the role of `.old`. `inflexa upgrade` uses the same swap.

### D6. The new binary runs before the restart

After the install, the service runs `<stable path> --version` with `INFLEXA_NO_UPDATE_NOTIFIER=1` and a limit of 60 s. The run must give a version that is not equal to the current one: the rule of `available`, which is "not equal", not "newer", because the user rule is the latest pair. A version equal to the current one, or a failed run, ends the apply at `failed`, and the `install.sh` path renames `.prev` back. Thus a broken download, and a stale Homebrew tap, never restart the server into nothing.

### D7. The stable path of an install

`stableExecutable(execPath)` maps `<prefix>/Cellar/<formula>/<version>/<rest>` to `<prefix>/opt/<formula>/<rest>`, and gives each other path as it is. npm puts the new binary at the same path, and the `install.sh` swap writes the same path. `spawnDetachedServer` starts `selfInvocation(args, stableExecutable())`.

### D8. The manager commands are the ones of the launcher

Homebrew: `<prefix>/bin/brew upgrade inflexa-ai/tap/inflexa` with `HOMEBREW_AUTO_UPDATE_SECS=0`, which refreshes the tap first. npm: `npm install --global --prefix <prefix> @inflexa-ai/inflexa@latest`, where `<prefix>` is the folder before `lib/node_modules`, and `npm` is found on the PATH of the server. Their output goes to the server log, and the error names the log. The limit is 900 s, as in the launcher.

### D9. `/gui/assets/` reads the previous root

The `ready` state of the gate gets `previousRoot`, set by `serve()`. An absent hashed asset of the current root comes from `previousRoot` when the file is there. A restart and an activation drop it: a tab that lives across a restart reloads, because `bundle.current` changes.

### D10. The CLI version rule of the bundle stays

`gate.ts:311` asks the bundle route again after a CLI version change. It stays: after a CLI update, it costs one request to the bundle route, which finds the installed version and downloads nothing. The removal is not necessary for #1036.

The rule can install a newer bundle with no click of the update button. Each path that changes the CLI version is an update that the person started: the apply of the button, an update of the launcher app, or `brew upgrade` in a terminal. The user rule gives each update the latest CLI and the latest bundle, thus the rule obeys it.

### D11. The launcher tests `.prev` before it puts it back

The launcher runs `inflexa --version` once, when it can use the answer: a `.prev` exists, or the app version is SemVer (each release). A development build with no `.prev` runs no `--version`, as before. When the run fails (a status that is not 0, a signal, or no start), and `<real path>.prev --version` succeeds, it renames `.prev` over the binary, and runs no upgrade in that open. A run past the limit is no failure: the first run of a new binary can be slow, for example while macOS scans it. A failure of both is an environment fault, for example a bad `config.json`, and the app changes no file.

## Responsibility map

### Rules

| Id | Rule | Enforced at | Test | Findings |
| --- | --- | --- | --- | --- |
| R1 | Each update route answers the contract body, each version without `v`, independent of `API_VERSION`. | `src/server/routes/updates.ts:17`, `src/api/updates.ts`, `src/modules/update/service.ts:72` (`plainVersion`) | `routes/test/updates.test.ts` "before the first check", "POST /check" (`toStrictEqual`) | |
| R2 | `available` = a part whose `current` and `latest` are not `null` and not equal. `bundle.current` comes only from the gate state, and `bundle.latest` is `null` while the gate serves no bundle. A check that started before a committed bundle apply keeps no bundle value. | `src/modules/update/service.ts:78`, `:102`, `:125` | `update/test/service.test.ts` "the check" cases, "a check that asked before a bundle apply" | K2, K4, K9 |
| R3 | A check runs from the timer only with a session and a check 30 min old; `POST /check` runs at once; a running check is joined. | `src/modules/update/service.ts:138-141`, `:120` (`checking ??=`) | service "the look of the check" cases, "a check while one runs joins it"; route "no browser session", "first read of a browser session" | |
| R4 | The CLI check ignores `INFLEXA_NO_UPDATE_NOTIFIER` and gives `null` for a source build. | `src/modules/update/service.ts:225-226` | service "a server that the launcher started", "a build from source" | |
| R5 | The bundle latest comes only from a licensed answer through the gate `ask()`; the outcome applies as the daily question. The update check (`recheck`) is the one owner of the license state of a served GUI. | `src/modules/license/gate.ts:523-559` | gate tests: `recheck` lost seat, activation page | T1, K8, K17 |
| R6 | `POST /apply` answers 409 when not available or when an apply runs, 202 else; `failed` permits a new apply. | `src/modules/update/service.ts:200-203`, `src/server/routes/updates.ts:25` | route "nothing to update", "an update that runs", "a failed apply lets a new apply start" | |
| R7 | Nothing changes before each part is downloaded and verified. | `src/modules/update/service.ts:149-161` | route "a failed CLI download", "a bundle with a wrong digest"; service stageCli "a failed download" | K3 |
| R8 | The CLI install and the restart come before the bundle `serve()`; a CLI or restart failure puts back `.prev` and discards a bundle folder that the stage made. | `src/modules/update/service.ts:163-186` | service "a new binary that does not run", "a successor that does not start"; route "a successor that does not start" | K6 |
| R9 | An update never deletes the served folder; `/gui/assets/` falls back to `previousRoot`. | `src/modules/license/gate.ts:649`, `src/modules/license/bundle.ts:107`, `src/server/routes/gui.ts:585-592` | bundle keep test, gui "the hashed assets of the previous bundle" (a file outside `assets/` gives the new page), route "a bundle-only update" | K12 |
| R10 | The swap keeps `<real binary>.prev`; on POSIX the binary path is never absent. | `src/modules/update/apply.ts:92`, `:110` | apply tests: `.prev`, old `.prev` replaced; service stageCli "through a link"; apply "a swap that fails" | K14, K15, K19, K26 |
| R11 | The new binary runs `--version` with a new version before the restart. The run of `--version` and of a manager command ends within its limit, its descendants and the reads of its output included: at the limit the run sends SIGKILL to its process group while the child runs (after the exit of the child, the group id can name a different process, thus the run only closes the pipes), and waits at most 100 ms more for the exit of the child and the text of its reads. A read past its bound ends the child the same way. At the return, a child that the run ended exited, unless the 100 ms passed (a child in an uninterruptible sleep). A read that did not end within the 100 ms gives an empty `fault`, which fails closed (no caller gives a stream whose cancel waits, thus no test reaches it). The run gives a `Result` on each path: a kill that fails (a child that ended, or that runs as a different user) changes nothing. A child that ended before the limit while a descendant held its output gives its status or its signal. A status 0 keeps the text read before the limit. A failure, a run past the limit included, restores `.prev` (`install.sh`) and names the limit. One bounded run serves the update, `container.ts`, and `credential.ts`. | `src/lib/bounded_run.ts:69`, `:87-98`, `:129-144`; `src/modules/update/service.ts:301-320`, `:327-362` | service stageCli "exits with 1", "runs the current version", "runs past its limit", "scenario: a new binary that ignores SIGTERM", "exits 0 and leaves a child on its output", "leaves a child on its output and exits with the status 3", "and a signal ends", "a signal ends, or that prints past its bound", "the system cannot start" (ENOEXEC), "a brew that a signal ends", "a brew that ignores SIGTERM ends at its limit with each of its children"; container "capture with a deadline"; setup "the limit of an engine query kills its command", "the limit of 60 s kills its command"; credential "the limit of a command", "the reads of a command end with the call", "a stdout past its bound ... the command exited at the return" | T2, K16, K20, K25, T4, T5, K28, K29, K31, K32, K34, K35, K38, K39, K40, K41 |
| R12 | The successor starts from the stable path. | `src/server/serve.ts:563`, `src/modules/update/channel.ts:107` | channel tests, serve spawn test | |
| R13 | Homebrew runs the brew of its prefix with `HOMEBREW_AUTO_UPDATE_SECS=0`; npm runs only for a `lib/node_modules` prefix. | `src/modules/update/channel.ts:143`, `:148` | channel tests; service stageCli Homebrew fake prefix, npm cases (real spawn) | T3, K13 |
| R14 | The launcher renames `.prev` only when the binary fails (an exit status that is not 0, a signal, or no start) and `.prev` runs. A run past the version limit is not a failure: the first run of a new binary can be slow. | `launcher/macos/Sources/LauncherCore/Launcher.swift:207-211`, `:239` | `LauncherTests.swift` `RestoreTests` (a past-limit run, a signal, random bytes) | K1 |
| R15 | Only the apply run writes the apply state. | `src/modules/update/service.ts:146`, `:163`, `:181`, `:193`, `:203` | route and service tests of each phase | K11 |
| R16 | The apply applies no license outcome: an answer of the bundle route that is not an offer, or no credential, fails the apply with its error, and changes no state, no key, no record, and no session. | `src/modules/license/gate.ts:563-602` | gate "the bundle of an update": "an apply whose key the bundle route refuses", "no longer licenses", "gives no answer", "an apply with no sign-in and no key", "a sign-in with no answer", "a sign-in that failed", "install ID the server cannot read", "asks no license question" | T1, K21, K22, K23, K24, K30 |

### Access

| Caller | Action | Owner of the data | Answer |
| --- | --- | --- | --- |
| A client with the bearer token | each update route | the local user | allowed |
| A browser with the session cookie, `Sec-Fetch-Site: same-origin` | each update route | the local user | allowed |
| A request with no credential, or a cookie with a cross-site fetch | each update route | the local user | 401 |
| A page of a different origin, or a rebound host name | each route | the local user | 403 (`hostOriginGuard`) |

### Copies

| Copy | Key | Writer | Invalidation | Maximum staleness |
| --- | --- | --- | --- | --- |
| The last check (`cli.latest`, `bundle.latest`, `checkedAt`) | process | the check; the apply sets `bundle.latest` to the offer. The `bundleVersion` of the license answer and the offer of the bundle route name the same manifest version (the contract of #1036), and Nexus selects no bundle for each CLI version (the user rule: the latest pair) | the next check; `bundle.latest` reads as `null` while the gate is not `ready` | 31 min while a session exists, unbounded with no session (no reader) |
| The served root and version of the gate | process | the activation, `serve()` | the next activation or `serve()` | none: read per request |
| The bundle of `license.json` | data root | the activation, `serve()` | the next write | none for this process. A write that fails is logged, and the next start serves the old bundle |
| `previousRoot` | process | `serve()` | the next `serve()`, an activation, a restart | until the next update |
| `pageOf` of `/gui/` | root | the gui route | a change of the root | none |

### Concurrency

| Operation A | Operation B | Result |
| --- | --- | --- |
| check | check | B joins A |
| apply | apply | B gets 409 |
| check | apply | the apply uses the values at its start; a check that started before a bundle `serve()` drops its bundle value, thus it cannot write an older `latest` over the served version |
| apply `serve()` | an activation | `serve()` switches the root only in `ready`, and always writes the record; the activation reads the record |
| apply | a check that loses the seat | `serve()` writes the record only; the GUI shows the activation page |
| apply restart | a shutdown request | no successor; the server stops; the new binary runs at the next start |
| apply restart | a successor that does not start | `.prev` goes back (`install.sh`), the bundle is discarded, the state is `failed` |
| apply | `inflexa upgrade` in a terminal | different staged names; the last rename wins; a `.prev` link that exists fails one swap with `swap_failed` |
| a GUI request | the root switch | one read of the state per request |
| apply restart | a chat turn that runs | the drain waits up to 60 s, then aborts the turn; a run resumes through DBOS recovery. The GUI tells the person before the apply that the app can restart (user rule), and it can read `GET /api/v1/server/activity` |
| the apply asks the bundle route | a sign-out, a sign-in, or a new key during the request | the answer changes no state and deletes no key (R16) |
| the 30-minute license question | a `failed` answer (an unreadable key, a failed token read) | the GUI ends at most 30 min after the fault (D2), once: a gate that is not `ready` asks nothing |

### Questions for the user

Answered by Linus on 2026-12-15, preliminary (a card for the user is open):

1. `bundle.current` is `null` when the server serves no bundle: yes.
2. `.prev` is kept for an `install.sh` install only; Homebrew and npm keep their own versions: yes.
3. `HOMEBREW_AUTO_UPDATE_SECS=0` for the one upgrade command: yes.
4. The 30-minute license answer applies as the daily one: yes.

## Risks / Trade-offs

- [`available` is "not equal", thus a `releases/latest` lower than the installed CLI offers an older CLI over a data folder that a newer CLI migrated] → the contract of #1036 fixes the rule (the latest pair). The release process never moves `releases/latest` back. `inflexa upgrade` keeps its "newer" rule.
- [A Windows install that updated before this change keeps its `<binary>.old`] → one file of disk space, no fault. A sweep is a migration, which the user did not ask for.
- [A folder on a file system with no hard links, or a binary that Linux `protected_hardlinks` refuses to link] → the swap fails with `swap_failed` and changes nothing. The message names the path.
- [A descendant of a manager command that leaves its process group (its own session) outlives the limit] → the apply is `failed`. A new apply can start a second `brew` while that descendant runs, and `brew` refuses with its own lock. The limit is 900 s, as in the launcher.
- [A descendant of a `--version` run or of a manager command that exited before the limit outlives the run] → after the exit, the group id can name a different process, thus the run sends no signal. It closes the pipes at the limit, thus the descendant fails its next write, and no apply waits for it.
- [Windows has no process group] → the end of a run reaches its child only, and a descendant outlives it. The reads close at the limit, thus no apply waits for a descendant.
- [Linux can refuse to run the new binary with ETXTBSY while another child holds the staged file open for write] → not seen. The result is one `failed` apply with `.prev` back, and the next apply works.
- [Windows has a gap of two renames, and npm on Windows cannot replace a running binary] → the existing Windows behavior; the error message names the failure.
- [A record write that fails after the CLI install] → logged as today; the next start serves the old bundle, and the update button offers the bundle again.
- [A tab that lives across a restart loses the fallback of D9] → the tab reloads when `bundle.current` changes.
- [An activation that installs during an apply can delete the staged folder] → `serve()` records a missing folder, and the next activation asks the bundle route again.

# Tasks

## 1. The binary swap and the stable path

- [x] 1.1 Split `applyUpdate` (`src/modules/update/apply.ts`) into a stage (download, SHA-256, `chmod`) and a swap that keeps `<binary>.prev` (POSIX: link then rename; Windows: rename aside), plus a restore of `.prev`; delete the `.old` sweep. Verify: `apply.test.ts` asserts `.prev` holds the old binary, an old `.prev` is replaced, a failed download leaves the binary and no staged file, and a restore puts the old binary back.
- [x] 1.2 Add `stableExecutable` and the manager command to `src/modules/update/channel.ts` (Homebrew `opt` path and `brew` of the prefix with `HOMEBREW_AUTO_UPDATE_SECS=0`; npm `lib/node_modules` prefix; `null` outside). Verify: `channel.test.ts` cases for each channel.
- [x] 1.3 Give `selfInvocation` an executable parameter, and start the detached server from `stableExecutable()` in `spawnDetachedServer`. Verify: a `serve.test.ts` case with a fake Cellar path asserts the argv of the spawn.

## 2. The license gate and the bundle

- [x] 2.1 Read `bundleVersion` of a licensed answer in `src/modules/license/nexus.ts`. Verify: `nexus.test.ts` cases for a value, no value, and a value that is not a string.
- [x] 2.2 Add `recheck()` to the gate, and make `dailyCheck` call it. Verify: `gate.test.ts` asserts the bundle version of a licensed answer, the lost seat path, and no Nexus request on the activation page; the daily question tests stay green.
- [x] 2.3 Add a `keep` list to `installBundle`, and `stageLatestBundle()` to the gate with `serve()` and `discard()`; `serve()` sets `previousRoot`. Verify: gate tests: the served folder stays, `serve()` switches the root and writes the record, `discard()` removes only a folder that it made, the offer of the served version gives `null`.
- [x] 2.4 Serve an absent hashed asset from `previousRoot` in `src/server/routes/gui.ts`. Verify: `gui.test.ts` asserts 200 for an asset of the previous root and 404 for an asset of no root.

## 3. The update service and its routes

- [x] 3.1 Add the wire types `src/api/updates.ts`.
- [x] 3.2 Add `createUpdateService` in `src/modules/update/service.ts`: the check, the timer from the first request, `available`, the apply phases, the CLI stage of each channel, the `--version` run, the restart, and the roll back after a failed restart; a check that started before a bundle `serve()` drops its bundle value. Verify: service tests with a fake release, a fake Nexus, a manual timer, and script binaries that the real spawn runs.
- [x] 3.3 Add `src/server/routes/updates.ts` and mount it in `buildApp` at `/api/v1/updates`. Verify: `routes/test/updates.test.ts`: the contract shape of each route, 202 and 409 of the apply, 401 with no credential, and a bundle-only apply that serves the new `index.html` with no restart.

## 4. The launcher

- [x] 4.1 Put back `<binary>.prev` in `Launcher.swift` when `--version` fails and `.prev --version` succeeds, with no upgrade in that open. Verify: `LauncherTests.swift` cases for a restore, for no restore when both fail, and for no change when the binary runs; `swift test` passes.

## 5. Close

- [x] 5.1 Run `bun run typecheck`, `bun run lint`, `bun run format:file` on the changed files, and the tests of the changed packages through `bell-labs permit`.

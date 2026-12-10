# Tasks

## 1. A setup run and a boot do not overlap

- [x] 1.1 Write the tests first: in `src/cli/test/setup_run.test.ts`, `inflexa setup --yes --embeddings off` against a server in `starting` exits 1 and writes no config, and Ctrl+C during the phase read exits 130 and removes the marker. Run them and record the failure output.
- [x] 1.2 Write the unit tests: the gate step and the marker reads in `src/server/test/setup.test.ts`, the boot during a run in `src/server/routes/test/setup.test.ts`, `claimSetupRun` in `src/client/test/server.test.ts`, and the 503 message in `src/server/test/http.test.ts`.
- [x] 1.3 Add `SETUP_RUN_LOCK_KEY`, the gate step `terminal_setup`, `watchSetupRun`, `claimSetupRun`, the marker in the `setup` action, the 503 text, the TUI offer, and `API_VERSION` 7. The tests of 1.1 and 1.2 pass.
- [x] 1.4 Write the tests first: `setupBusy` in `src/server/test/app.test.ts`, the refusal of the run in `src/client/test/server.test.ts`, and the marker read before the write in `src/server/test/setup.test.ts` and `src/modules/infra/test/setup.test.ts`. Record the failure output.
- [x] 1.5 Add `setupBusy` to the server state, the refusal of the run on it, and the marker read just before the engine write and the Postgres write. The tests of 1.4 pass.

## 2. Integration

- [x] 2.1 Run `bun run typecheck`, `bun run lint`, and the tests of the changed packages. Each passes.

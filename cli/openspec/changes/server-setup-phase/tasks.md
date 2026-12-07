# Tasks

## 1. The wire contract

- [ ] 1.1 Add `setup_required` to `ServerPhase` and `ServerBootState`, add `SetupStepId`, and raise `API_VERSION` to 4 in `src/api/server.ts`. Done when: the typecheck names each exhaustive switch over the phase that needs the new case.
- [ ] 1.2 Add `src/api/setup.ts` with `SetupStatus`, `EngineSetup`, `EngineProbe`, `PostgresSetup`, `PostgresJob`, `ConnectionSetup`, and the request bodies of the design. Done when: the typecheck passes.

## 2. The shared setup steps

- [ ] 2.1 Move the sandbox refusal of `setup()` into `engineExecutor(rt)`, and add `selectEngine(rt)` (probe with no fallback, `engineExecutor`, save) for the route. `setup()` keeps its fallback and its save position. Done when: the setup tests pass, and an answered `--runtime` that does not answer still fails with its message.
- [ ] 2.2 Move the Postgres steps after the settings of `setup()` into `provisionPostgresStack(rt, mode, conn, { force, start, onStep, onPullProgress })`, and call it from `setup()` with its spinner. Done when: the setup tests pass, `--force` still pulls each image, and `--no-start` still starts no container.
- [ ] 2.3 Add the setup gate read (`engine`, `postgres`, `connection`) that writes nothing. Done when: Hipp's tests show each missing step on a fresh data home, and no config write.

## 3. The boot holder and the setup routes

- [ ] 3.1 Give the boot holder the phase `setup_required`: each attempt reads the gate first, and `start()` starts an attempt from `setup_required` and from `failed`. Done when: Hipp's boot tests show the gate, the boot again, and no attempt after `ready`.
- [ ] 3.2 Add the setup service (the Postgres job and the status reads) and `src/server/routes/setup.ts` with `GET /setup`, `PUT /setup/engine`, and `POST /setup/postgres`. Wire it in `serve.ts` and `app.ts`. Done when: Hipp's route tests cover each scenario of the `server-setup` spec.
- [ ] 3.3 Give the 503 `unavailable` body and message of `src/server/http.ts` the phase `setup_required`. Done when: the route test of the 503 body passes.

## 3b. The embedding step and the restart (user decisions C67, C68)

- [ ] 3b.1 Add `embedding` to the setup gate and to `GET /api/v1/setup`. `PATCH /api/v1/settings` starts a boot attempt after a save. The `embedder` boot step prepares a missing built-in model. Done when: Hipp's tests cover the gate, the patch, and the self-heal, and the fresh-machine probe reaches `ready`.
- [ ] 3b.2 Add `POST /api/v1/server/restart`: the lifecycle starts the successor, which waits for the old pid, then stops. Done when: Hipp's tests cover the lifecycle and the route, and the probe shows a new pid and `startedAt` on the same port.

## 4. The sign-out

- [ ] 4.1 Split `logout()` into a core that gives a `Result`, and keep the output of `inflexa auth logout`. Done when: the logout tests pass.
- [ ] 4.2 Add `signOut()` to the license gate and `POST /api/v1/license/sign-out`. Done when: Hipp's tests show the state `signed_out`, the deleted files, and the 401 of the ended browser session.

## 5. The clients

- [ ] 5.1 Add the fetchers of the setup routes in `src/client/setup.ts`, and show the phase `setup_required` in `inflexa server status`. Done when: the client tests pass.
- [ ] 5.2 Send `POST /api/v1/server/boot` from `inflexa up` and from a `setup()` that succeeded, for a server in `setup_required` or `failed`. Done when: Hipp's tests show the request for each phase.
- [ ] 5.3 Show the setup steps in the TUI: the boot store maps `setup_required` to the setup recovery, and `app.tsx` offers the engine select dialog, the database confirm dialog, the sign-in, and the embedding confirm dialog. The header shows `setup needed`. Done when: Hipp's TUI tests cover the scenarios of the `tui-harness-chat` delta.

## 6. The contract test

- [ ] 6.1 Hipp writes the contract test of the managed-customer setup command. Done when: the test passes.

## 7. Integration

- [ ] 7.1 Run a fresh data home end to end: `server start` gives `setup_required`, the engine route and the Postgres route run, a credential appears, and the server reaches `ready` with no restart. Done when: the report records the real states.

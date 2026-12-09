# Tasks

## 1. The start of a stopped engine

- [x] 1.1 Add `readyEngine`, `EngineStartRequest`, and `EngineStartOpts` to `lib/container.ts`, with a command runner that is not bound to the runtime binary. Verify with `lib/test/container.test.ts`: an engine that runs starts nothing, Docker Desktop and the Podman machine of the default connection start on a start request on `darwin`, no start request starts nothing and gives the app, Linux and an endpoint that is not the app start nothing, a start command that fails gives `start_failed`, a start that does not end in time gives `start_timeout`, and `not_installed` and `denied` start nothing.

## 2. The boot error codes and the start request

- [x] 2.1 Replace `reason` with `code` from the union `BootErrorCode`, add `engine`, `app`, `version`, and `waitedMs` to the engine codes, add `app` to the step `container_engine`, add `BootRequest`, and raise `API_VERSION` to 5 in `api/server.ts`. Assign each harness boot error type to `OtherBootErrorCode`, thus a new type breaks the build. Verify with `bun run typecheck`.
- [x] 2.2 Move the step `container_engine` from `ensureProxyReady` to `bootServerRuntime`. `ensureProxyReady` takes the runtime from its caller, and `inflexa up` gives it. Map each engine fault to its code and engine. Verify with `server/test/boot.test.ts`: each case of issue #993, with and without a start request, and with `modules/infra/test/setup.test.ts` for the steps of the gate.
- [x] 2.3 Take the optional body `{ startEngine }` in `POST /api/v1/server/boot`, and give it to `ServerBoot.start`. Verify with `server/test/app.test.ts` and `server/test/boot.test.ts`: a request with no body starts no engine, a body that is not valid gives 400, and a request during an attempt joins it.
- [x] 2.4 Read `code` in `tui/hooks/boot.ts` and in each test that builds a boot error. Verify with the tests of the changed packages and `bun run lint`.

## 3. The setup gate

- [x] 3.1 Mark a run of the Postgres steps as started in `provisionPostgresStack` until it succeeds, and make the gate and `postgres.provisioned` read `postgresSetupFinished`. Each run writes its own marker, named by its UUIDv7, in a marker folder for each channel, after the compose file guard. A run that succeeds removes its marker and each older one. Verify with `modules/infra/test/setup.test.ts`, `server/test/setup.test.ts`, `server/routes/test/setup.test.ts`, and `server/test/boot.test.ts` (a Postgres job that did not finish starts no engine).

## 4. Integration

- [ ] 4.1 Do a manual run on macOS: stop Docker Desktop, start the server of the dev channel, send the start request, and make sure that the boot starts Docker Desktop and reaches `ready`.

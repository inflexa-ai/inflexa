# Tasks

## 1. The stored kind of the `auth` block

- [x] 1.1 Add `{ kind: "stored", scheme }` to `modelAuthSchema` in `src/lib/config.ts`. Proof: `bun run typecheck` names each `switch` on the kind that must get a case.
- [x] 1.2 Give `createCredentialSource` a required `readStored` option, and resolve the `stored` kind with it in `src/lib/credential.ts`. An absent key gives a `CredentialError` that names the credential store. Proof: unit tests for a stored key, an absent key, and a `401` refresh.
- [x] 1.3 Add the account `models.connection` and the read and write of the model key to `src/modules/customization/credentials.ts`. Pass the read at each caller of `createCredentialSource` (`runtime.ts`, `model_listing.ts`, `setup.ts`, `credentials.ts`). Proof: a boot test with a stored key and no environment key.

- [x] 1.4 Make the run of a helper command obey D7 in `src/lib/credential.ts` and `src/lib/bytes.ts`: the stdout bound, the stderr bytes kept and dropped, the limit, the end of the command, and the end of the reads at the return. Proof: unit tests of an endless stderr with and without a limit, of a long stderr that succeeds, and of a child that outlives the call.

## 2. The headless login core

- [x] 2.1 Split `runProviderLogin` in `src/modules/infra/setup.ts` into a headless core with `onAuthorize` and an `AbortSignal`, and the terminal wrapper. The core records the provider and sets the cloak. Proof: `inflexa setup` and `inflexa up` keep their output, except that a fault of the proxy config shows on the spinner line, and a unit test drives the core with a fake engine.
- [x] 2.2 Add the sign-in of the server: one lock, the core, a restart of a running proxy, and the removal of a stored key. Proof: unit tests for the lock, the abort, a failed login, a failed restart, and the removal.
- [x] 2.3 Add the delivery of a pasted callback, only to the port of the running login. Proof: unit tests for a delivery, no login, and a different port.

## 3. The headless direct write

- [x] 3.1 Split `probeCredentialSource` into the resolution of the source and the probe of a resolved credential. Proof: the existing probe tests pass with no change.
- [x] 3.2 Add the direct write: probe the credential, ping the model, store a key, then write the connection and the model pins in one config write. The same endpoint keeps its other fields and its pins. A command source removes a stored key. Nothing changes when a probe fails. Proof: unit tests for a key, a helper command, a rejection, an ambiguous status, and a new key for the same endpoint.

## 4. The routes

- [x] 4.1 Add the request body and the SSE frames to `src/api/setup.ts`, and `PUT /connection`, `POST /connection/sign-in`, and `POST /connection/sign-in/callback` to `src/server/routes/setup_connection.ts`, mounted under `/api/v1/setup/connection` beside the setup routes of `server-setup-phase`. The write answers `ConnectionWritten`: the `ConnectionSetup` of its `SetupService` and `restarting`. Each refuses a change while a boot runs or the server stops with 409. A success starts a boot attempt, or, in `ready`, a restart when the saved `models` block changed or an earlier change did not reach the runtime. Proof: route tests for each scenario of the spec delta.
- [x] 4.2 Make sure that no log line and no answer holds the key. Proof: a route test that sends a key and searches the answer, the config, and the captured log for it.

## 5. The batch setup

- [x] 5.1 Make sure that `inflexa setup --yes --connection direct --auth-command <cmd> --auth-scheme bearer` still probes and writes the command source. Proof: the existing answered-source tests pass.

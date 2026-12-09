# Tasks

## 1. Clean text

- [x] 1.1 Add `visibleText` beside `printable` in `lib/env.ts`. Proof: `lib/test/env.test.ts` cases for `ESC [ 2 J`, a C1 control, DEL, `U+202E`, `U+200B`, `U+2028`, a non-ASCII letter, and plain ASCII. The `printable` tests still pass.
- [x] 1.2 Clean the error excerpt of `pingMessagesEndpoint`: `visibleText`, then the redaction, then the cut. `isModelNotFoundBody` reads the raw body. Proof: tests in `modules/infra/test/setup.test.ts` for an escape sequence and a bidi mark in an error body, and for a key that a control character divides (the test fails before the fix).
- [x] 1.3 Drop each id that is not printable ASCII in `listedCandidates` (proxy/models.ts, which `listModelCandidates` and setup.ts share), `listConnectionModels` (model_listing.ts), and `listEmbeddingModels` (embedding/api_models.ts). Proof: tests for an id with an escape sequence beside a clean id, on the probe listing, on the cliproxy listing, and on the embedding listing (`embedding/api_models.ts`).
- [x] 1.4 Clean `version` and `host` in `discoverySchema`, and in `fetchServerState` and `requestServerBoot` the `version`, the provider and the model of a `ready` state, and the boot error, line by line. Print `e.path` and `e.logPath` through `printable`. Proof: `client/test` tests of the `other_host` and the version messages with a hostile discovery file and state.
- [x] 1.5 Clean a boot error where the server makes it: `fromHarnessBootError`, the error of the engine step, the error of the proxy and container gate, and the error of a boot that throws, in `server/boot.ts`, through one `visibleBootError` in `lib/env.ts` that the client also uses. Proof: `server/test/boot.test.ts`, a 503 of a route behind `requireRuntime` after a boot error with `ESC [ 2 J` and `U+202E` from each place, and a boot that throws such text.

## 2. Host policy

- [x] 2.1 Make `lib/model_endpoint.ts` with `fetchModelEndpoint` (moved from `model_listing.ts`, each importer updated) and `checkEndpointHost(baseURL, lookup)`. Proof: `lib/test/model_endpoint.test.ts` refuses each class (IPv4, IPv6, mapped, NAT64). It permits loopback, private, `100.64.0.0/10`, and `fc00::/7`. It covers a name with a refused address, and a lookup that fails.
- [x] 2.2 Check the host in `PUT /api/v1/setup/connection` and `POST /api/v1/setup/connection/models` through a `checkHost` route option, after the lock and before the helper command, with a lookup bound of 5 s. The listing reads the stop state again after the lookup. Proof: route tests in `server/routes/test/setup_connection.test.ts` refuse an IP literal of each class, and a name with a refused address. No command runs, no request goes out, and nothing is written. A loopback endpoint passes. A stop during the lookup refuses the listing with 409.
- [x] 2.3 Check the host in `GET /api/v1/embedding-models` through a `checkHost` route option, and make `listEmbeddingModels` use `fetchModelEndpoint`. Proof: route tests in `server/routes/test/machine.test.ts` for a refused name, and for a 302 from a loopback endpoint to a second loopback port, which gets no request.
- [x] 2.4 Check the `api-key` base URL of `PATCH /api/v1/settings` before its busy check and its write; a name that does not resolve passes. Proof: route tests in `server/routes/test/machine.test.ts` for a refused address, a base URL with no host, and a name that does not resolve.

## 3. The environment key

- [x] 3.1 Make `resolveModelApiKey` trim the key and refuse a key that is not a header token, and report the refusal in setup, the boot, and the listing. A run under `--no-validate` reads no key. Add the boot error code `model_api_key_unusable` to the closed list in `api/server.ts`, and raise `API_VERSION` to 6 (D11). Proof: `lib/test/env.test.ts`, the setup runs in `modules/infra/test/setup.test.ts`, `modules/harness/test/runtime.test.ts`, `modules/harness/test/model_listing.test.ts`, and the boot code in `server/test/boot.test.ts`.

## 4. Close

- [x] 4.1 Run `bun run typecheck`, `bun run lint`, and the changed test files. Format the changed files.

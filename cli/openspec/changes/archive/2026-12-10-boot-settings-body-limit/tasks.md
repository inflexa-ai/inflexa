# Tasks

## 1. The settings route refuses a stack change while the server boots

- [x] 1.1 Write the tests in `src/server/routes/test/machine.test.ts` first: a `PATCH` of `runtime` or `postgres` in `starting` answers 409 `conflict` and writes no config, a boot that starts during the host lookup refuses, `telemetry` and `embedding` save in `starting`, and `runtime` saves in `failed` and `ready`. Run them and record the failure output.
- [x] 1.2 `machineRoutes` takes `state` of the boot, and the settings route refuses a stack change in `starting` next to the busy test. The tests of 1.1 pass.

## 2. readBody refuses a body above its limit

- [x] 2.1 Write the tests in `src/server/test/http.test.ts` first: a body above `MAX_BODY_BYTES` answers 413 `body_too_large` and the handler does not run, a body at the limit reads, a chunked body with no `Content-Length` stops at the limit, a `Content-Length` above the limit refuses before a read, `maxBytes` raises the limit of one route, an optional blank body still reads as `{}`, and a read that fails still gives 400 `invalid_json`. A test over a real `Bun.serve` listener gets the JSON 413 for a chunked body above the limit. Run them and record the failure output.
- [x] 2.2 Add `body_too_large` (413) to `API_ERROR_STATUS`, and `MAX_BODY_BYTES` and the option `maxBytes` to `readBody`. The tests of 2.1 pass.
- [x] 2.3 The customization routes that write the content of a file state `FILE_BODY_MAX_BYTES`. A test in `src/server/routes/test/customization.test.ts` saves a skill file at the limit of the store whose each character is a control character. The test passes.

## 3. Review round 1

- [x] 3.1 `readBody` reads through `readPrefix`, and it cancels the body at an early refusal. A real-listener test covers a `Content-Length` above the limit.
- [x] 3.2 The file that an agent edit writes obeys `PROMPT_FILE_LIMIT`, the same as a write of the whole file. A test of each file route saves a file at the limit of the store.
- [x] 3.3 The input-path routes state `INPUT_PATHS_BODY_MAX_BYTES`. A test sends an input set above 1 MiB to each of them.
- [x] 3.4 A test of the projects route refuses a body above the limit. A render test of the config screen shows the refusal during the boot.

## 4. Integration

- [x] 4.1 Run `bun run typecheck`, `bun run lint`, and the tests of `src/server`. Each passes.

# Proposal

## Why

The security review of inflexa#996 found two gaps in the server routes (inflexa#1009). `PATCH /api/v1/settings` accepts a change of `runtime` while the server boots, thus the boot can start the engine that the person turned off. `readBody` reads a body of any size into memory, and the Bun default of 128 MiB is the only limit.

## What Changes

- While the boot phase is `starting`, `PATCH /api/v1/settings` refuses a change of `runtime` or `postgres` with 409 `conflict`, and it writes no config. The boot reads the engine selection and the Postgres settings, and the engine route and the Postgres route of the setup already refuse in `starting`. The route reads the phase after the host lookup of the `api-key` base URL, because a boot can start during the lookup.
- `readBody` refuses a body above a byte limit with the new error code `body_too_large` (413) before it reads the full body. The route does not run. The default limit is one constant of 1 MiB.
- A route that must take more states its own limit through an option of `readBody`. A customization route that carries the content of a file states a limit for the largest file of the store in JSON. A route that takes a list of input paths states 16 MiB.

## Capabilities

### New Capabilities

### Modified Capabilities
- `server-setup`: a settings change refuses a change of `runtime` or `postgres` in the phase `starting`.
- `local-server`: the error code `body_too_large` (413), and the byte limit of a JSON body.

## Impact

- `cli/src/server/routes/machine.ts`: the settings route reads the boot phase. `machineRoutes` takes `state` of the boot beside `start`.
- `cli/src/server/http.ts`: `readBody` counts the bytes of the body, and `MAX_BODY_BYTES` is the default limit.
- `cli/src/api/common.ts`: the code `body_too_large` with the status 413. A client that reads an error body gets one more code.
- `cli/src/server/routes/customization.ts`: the routes that write the content of a file state their limit.
- `cli/src/modules/customization/service.ts`: an inline agent prompt obeys the limit of the agent file.
- `cli/src/server/routes/analyses.ts`: the routes that take a list of input paths state their limit.
- No dependency.

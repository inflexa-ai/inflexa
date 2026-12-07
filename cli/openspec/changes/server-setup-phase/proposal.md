# Proposal

## Why

On a fresh machine the server starts its boot at once, and the boot fails with `sign_in_required` or `infra_unready`. A GUI user has no terminal to repair it. Thus the server must know that it needs setup, and it must give the routes that set up the machine. Then the GUI wizard, the TUI, and `inflexa setup --yes` use one setup model (issue #971, epic #975).

## What Changes

- **BREAKING** (wire): a new boot phase `setup_required`. Before each boot attempt, the server reads the setup gate: a selected container engine, a provisioned Postgres stack, an AI connection, and an embedder. If one is missing, the phase is `setup_required` with the missing steps, and no boot runs. `API_VERSION` goes from 3 to 4.
- A new route `GET /api/v1/setup` gives the setup status of each dependency: the container engine, Postgres, the AI connection, the sandbox images, and the license.
- A new route `PUT /api/v1/setup/engine` probes and selects the container engine, with the hard-gate rule of the `--runtime` answer.
- A new route `POST /api/v1/setup/postgres` saves the Postgres settings and runs the Postgres steps of setup in the background, with progress.
- The boot starts again after a setup change: each setup route and `POST /api/v1/server/boot` start a new attempt from `setup_required` and from `failed`. `inflexa up` and `inflexa setup` ask a server in `setup_required` to boot again too.
- A new route `POST /api/v1/server/restart` starts a successor server process and stops, thus a settings change after `ready` applies (user decision C67). A settings change in `setup_required` or `failed` starts a boot attempt, and the embedding step uses it (user decision C68).
- A new route `POST /api/v1/license/sign-out` signs the user out: the logout of `inflexa auth logout`, the license gate back to `signed_out`, and the end of each browser session.
- The TUI shows the missing setup step in place of a failed boot, and it does the step through the routes.
- A contract test runs the setup command of a managed customer through the batch answers.

## Capabilities

### New Capabilities

- `server-setup`: the setup gate of the boot, the setup status route, and the setup routes of the container engine and of Postgres.

### Modified Capabilities

- `local-server`: the boot phases and the boot again after a change, `inflexa up` after a setup, and the sign-out route of the license routes.
- `tui-harness-chat`: the boot gate of the chat shows and does the missing setup step.
- `setup-answers`: the setup command of a managed customer resolves with no prompt, and a setup that succeeds asks the waiting server to boot.
- `cliproxy-credential-health`: a boot with no credential ends in `setup_required` with `connection`, and only a dead credential fails the boot with `sign_in_required`.
- `local-embeddings`: the readiness gate prepares a missing built-in model, and the settings patch writes only the config.
- `data-profile-launch`: a prerequisite that is a missing setup step gives `setup_required`, not a boot error.

## Impact

- Wire contract: `cli/src/api/server.ts` (`ServerBootState`, `ServerPhase`, `API_VERSION`), a new `cli/src/api/setup.ts`, `cli/src/api/license.ts` (sign-out).
- Server: `cli/src/server/boot.ts`, `cli/src/server/serve.ts`, `cli/src/server/app.ts`, `cli/src/server/http.ts`, a new `cli/src/server/routes/setup.ts`, `cli/src/server/routes/license.ts`, `cli/src/modules/license/gate.ts`, `cli/src/modules/auth/logout.ts`.
- Setup logic: `cli/src/modules/infra/setup.ts` shares the engine choice and the Postgres steps with the routes.
- Clients: `cli/src/client/server.ts`, `cli/src/client/commands/server.ts`, a new `cli/src/client/setup.ts`, `cli/src/tui/hooks/boot.ts`, `cli/src/tui/app.tsx`.
- Each client of API version 3 refuses a server of version 4, with the message that exists.

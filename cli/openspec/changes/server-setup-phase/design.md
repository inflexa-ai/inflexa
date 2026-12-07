# Design

## Context

The boot holder (`src/server/boot.ts`) has the phases `starting`, `ready`, and `failed`. `serve.ts` starts the boot at once after the bind. On a fresh machine the boot pins a runtime, writes the proxy config, and then fails with `sign_in_required` (probe on a fresh data home, 2026-12-07). `start()` does nothing after `ready`.

The setup logic is `setup()` in `src/modules/infra/setup.ts`. Its batch path takes `SetupAnswers` and never prompts. The engine part and the Postgres part of that path are inline in `setup()`, beside the clack output.

The harness runtime registers its DBOS workflows one time for each process (`src/modules/harness/runtime.ts`, the comment of the composition root and `bootHarnessRuntime`). Thus a second runtime in the same process is not possible.

## Goals / Non-Goals

**Goals:**

- A fresh machine starts the server in `setup_required`, not in `failed`.
- The setup routes do the engine step and the Postgres step, and the server then boots with no process restart.
- The GUI wizard, the TUI, and `inflexa setup --yes` share one implementation of each step.

**Non-Goals:**

- The AI connection routes: the provider sign-in, the stored key, and the helper command (issue #972). This change only reads the state of the connection.
- A new boot of a runtime that is `ready`. DBOS registers once for each process. A change after `ready` applies at the next start of the server, as today.
- The ports (issue #973) and the macOS app (issue #974).

## Contract

This section is the wire contract for the GUI wizard (himmel#342) and for issue #972. The types go into `src/api/server.ts`, `src/api/setup.ts`, and `src/api/license.ts`.

### The boot phase

```ts
export const API_VERSION = 4;

export type ServerPhase = "setup_required" | "starting" | "ready" | "failed";

/** A setup step that the boot needs, in the setup order. */
export type SetupStepId = "engine" | "postgres" | "connection";

export type ServerBootState = ServerIdentity &
    (
        | {
              phase: "setup_required";
              /** Each missing step, in the setup order. Not empty. */
              missing: SetupStepId[];
              /** The Postgres job of this server process, or `null` when none ran since the last boot attempt. */
              postgresJob: PostgresJob | null;
          }
        | { phase: "starting"; boot: BootProgress }
        | { phase: "ready"; connection: ServerConnection }
        | { phase: "failed"; bootError: ServerBootError; attemptStartedAt: string; failedAt: string; failedStep: BootStepId | null }
    );
```

A boot attempt starts in `starting` with `step: null`. It reads the setup gate first. A missing step ends the attempt in `setup_required`. Otherwise the attempt runs its boot steps as today.

The 503 `unavailable` body of a runtime route gives `details.phase: "setup_required"` and `details.step: null`.

### The setup status

`GET /api/v1/setup` answers 200 with `SetupStatus`. The read writes nothing, and it never asks Nexus.

```ts
export type SetupStatus = {
    engine: EngineSetup;
    postgres: PostgresSetup;
    connection: ConnectionSetup;
    /** The body of `GET /api/v1/sandbox`. */
    images: MachineSandboxReadiness;
    /** The state of the license gate, or `null` before the first activation of this server. */
    license: LicenseState | null;
};

export type EngineSetup = {
    /** The runtime of the config, or `null` when none is selected. */
    selected: ContainerRuntimeId | null;
    /** True when `selected` is not null and its engine answers. */
    ready: boolean;
    /** Each engine that inflexa supports, in the registry order. */
    engines: EngineProbe[];
};

export type EngineProbe = {
    id: ContainerRuntimeId;
    label: string;
    /** True when the engine answers. */
    ready: boolean;
    /** Why the engine does not answer, with the remedy, or `null` when it answers. */
    message: string | null;
};

export type PostgresSetup = {
    /** True when the compose file of the stack exists. */
    provisioned: boolean;
    /** The resolved Postgres connection. The password never leaves the server. */
    settings: PostgresSettings;
    /** The Postgres job of this server process, or `null` when none ran. */
    job: PostgresJob | null;
};

/** The steps of the Postgres job, in order. */
export type PostgresStepId = "settings" | "compose_file" | "images" | "containers" | "database";

export type PostgresStepRunning = {
    id: PostgresStepId;
    startedAt: string;
    /** Only the step `images` gives it, while the engine API reports bytes. */
    progress?: BootPullProgress;
};

export type PostgresStepDone = { id: PostgresStepId; startedAt: string; endedAt: string };

export type PostgresJob =
    | { state: "running"; startedAt: string; step: PostgresStepRunning | null; done: PostgresStepDone[] }
    | { state: "succeeded"; startedAt: string; endedAt: string; done: PostgresStepDone[] }
    | { state: "failed"; startedAt: string; failedAt: string; failedStep: PostgresStepId | null; message: string; done: PostgresStepDone[] };

export type ConnectionSetup = {
    mode: "cliproxy" | "direct";
    /** The configured vendor slug. */
    provider: string;
    /** `cliproxy`: a provider credential file exists. `direct`: always true, the boot reports a bad direct connection. */
    ready: boolean;
};
```

### The setup routes

Each setup route needs the bearer token or a session cookie, the same as each `/api/` route.

| Route | Body | Answer |
| --- | --- | --- |
| `PUT /api/v1/setup/engine` | `{ runtime: "docker" \| "podman" }` | 200 `EngineSetup`, then the server starts a boot attempt |
| `POST /api/v1/setup/postgres` | `{ host?, port?, database?, user?, password? }` | 202 `PostgresSetup` with the running job |
| `POST /api/v1/server/boot` | none | 202 `ServerState`, as today, and it also starts an attempt from `setup_required` |
| `POST /api/v1/license/sign-out` | none | 200 `LicenseState` (`signed_out`) |

The errors:

- `PUT /setup/engine`: 400 `validation_error` for an unknown runtime. 409 `conflict` when the phase is `starting` or `ready`. 409 `conflict` with the message of the engine when it does not answer, or when it cannot run the sandbox (rootless Docker, userns-remap).
- `POST /setup/postgres`: 400 `validation_error` for a bad field, or a port that is a reserved channel default. 409 `conflict` when the phase is `starting` or `ready`, when a Postgres job runs, or when no selected engine answers.

The body of `POST /setup/postgres` uses the `postgres` block of the setup answers. An absent field keeps its current value. An empty body keeps each value, thus `{}` is "use the defaults".

## Decisions

### The gate reads facts that exist, and writes nothing

The setup gate runs before each boot attempt:

- `engine`: the config selects a runtime, and `ensureReady` of that runtime succeeds. A fresh machine has no selection. Each machine that booted once has one, because the boot pins it.
- `postgres`: the compose file of the stack exists, and no Postgres job runs. Each machine that booted past its sign-in, or ran `inflexa setup`, has one. No new marker file is necessary.
- `connection`: in `cliproxy` mode, a provider credential file exists. In `direct` mode the gate passes, and a bad block fails the boot as today with `model_connection_invalid`.

Alternative: classify the boot error after the attempt (`sign_in_required` becomes `setup_required`). Rejected: the attempt writes the runtime pin and the proxy config before it fails. Also the GUI could not tell a fresh machine from a broken one.

Alternative: a marker file "setup done". Rejected: an existing installation has no marker, and each upgrade would ask for setup again.

### A Postgres job runs in the server, not in the boot

The Postgres job is a background job of the setup service. The route answers 202 at once. The job runs these steps: `settings` (save the answered fields, the same as the batch path), `compose_file`, `images` (pull the missing images with the byte progress of the boot), `containers` (compose up), and `database` (wait for Postgres, make the database, install pgvector). At success the job starts a boot attempt.

The phase stays `setup_required` while the job runs, and the gate counts `postgres` as missing. Thus a `POST /api/v1/server/boot` during the job cannot start a boot that races the compose up.

### The step logic is shared with `setup()`

Two functions move out of the body of `setup()` into `src/modules/infra/setup.ts`:

- `selectEngine(id)`: probe the named runtime with no fallback, refuse an engine that cannot run the sandbox, and save the selection.
- `provisionPostgresStack(rt, mode, answered, onStep, onPullProgress)`: the Postgres steps above.

`setup()` calls them in its batch and interactive paths, with its spinner on `onStep`. The routes call them with the job progress. Thus the three front ends run one implementation.

### A boot again only before `ready`

`start()` starts an attempt from `setup_required` and from `failed`, and it does nothing while an attempt runs or after `ready`. A second runtime in one process is not possible (DBOS). The setup routes refuse a change in `starting` and in `ready` with 409 `conflict`, because the engine and the Postgres stack are in use then.

### The sign-out

`logout()` of `src/modules/auth/logout.ts` gets a core that gives a `Result` and prints nothing. `inflexa auth logout` prints from it, and the route calls it. The license gate gets `signOut()`: it sets `signed_out` with no notice, a later end of a device flow leaves that state, and it ends each browser session. The browser of the request then gets 401 on its next request, and the GUI signs in again with a new link.

### The TUI

The TUI boot store maps `setup_required` to a failed boot with a setup recovery. It offers the first missing step with the dialogs that exist (no new design block):

- `engine`: a `SelectDialog` of the engines of `GET /api/v1/setup`, with the state of each. A choice sends `PUT /api/v1/setup/engine`.
- `postgres`: a `ConfirmDialog` for the default settings. The confirm sends `POST /api/v1/setup/postgres` with `{}`. The boot indicator shows the running Postgres step. A failed job offers the step again with its message.
- `connection`: the `sign_in` recovery that exists. `inflexa up` signs in, and it asks the server to boot.

The header shows `setup needed`.

### `inflexa up` and `inflexa setup`

`bootServerAfterUp` sends `POST /api/v1/server/boot` to a server in `setup_required` or `failed`. `setup()` calls it after a run that succeeded. Thus a managed customer can run `inflexa setup --yes` while the server waits in `setup_required`.

## Risks / Trade-offs

- [A compose file that a user deleted by hand makes the gate ask for the Postgres step again] → The step is idempotent: it writes the compose file and starts the stack that exists.
- [A Docker daemon that stopped on a configured machine shows `setup_required` with `engine`, not `failed`] → This is the correct remedy for a GUI user: the engine step names the engine that does not answer.
- [The engine probe spawns `<engine> info` for each engine in `GET /api/v1/setup`] → The probe has the timeout of the engine query. The GUI reads the status on its own edges, not in a tight poll. `GET /api/v1/server` does not probe.
- [A client of API version 3 cannot read a server of version 4] → The version check that exists refuses it with the stop-and-retry message.
- [The engine and the connection messages can name a terminal command] → The GUI shows them as text. Issue #972 replaces the connection remedy.

## Migration Plan

No data migration. An existing installation has a runtime pin, a compose file, and a credential, thus its server boots as before.

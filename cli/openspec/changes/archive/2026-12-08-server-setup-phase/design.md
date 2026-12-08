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
- A new boot of a runtime that is `ready` in the same process. DBOS registers once for each process. A change after `ready` applies through `POST /api/v1/server/restart`: a new server process.
- The ports (issue #973) and the macOS app (issue #974).

## Contract

This section is the wire contract for the GUI wizard (himmel#342) and for issue #972. The types go into `src/api/server.ts`, `src/api/setup.ts`, and `src/api/license.ts`.

### The boot phase

```ts
export const API_VERSION = 4;

export type ServerPhase = "setup_required" | "starting" | "ready" | "failed";

/** A setup step that the boot needs, in the setup order. */
export type SetupStepId = "engine" | "postgres" | "connection" | "embedding";

export type ServerBootState = ServerIdentity &
    (
        | {
              phase: "setup_required";
              /** Each missing step, in the setup order. Not empty. */
              missing: SetupStepId[];
              /** The last Postgres job of this server process, or `null` when none ran. */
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

`GET /api/v1/setup` answers 200 with `SetupStatus`. The read writes nothing, and it never asks Nexus. A GUI shows the `reason` of an engine and of the embedder, never a `message`: no screen tells a GUI user to run a terminal command (decision of Linus for C4, 2026-12-07).

```ts
export type SetupStatus = {
    engine: EngineSetup;
    postgres: PostgresSetup;
    connection: ConnectionSetup;
    embedding: EmbeddingSetup;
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
    /** Why the engine does not answer, for the GUI to put in its own words, or `null` when it answers. */
    reason: "not_installed" | "not_running" | "denied" | null;
    /** The same fault for the TUI and the CLI, with a remedy that can name a terminal command. A GUI does not show it. */
    message: string | null;
};

/** The `details` of the 409 `conflict` of `PUT /api/v1/setup/engine` for an engine that setup refuses. */
export type EngineConflict = {
    /** The engine does not answer, or it answers but cannot run the sandbox (rootless Docker, userns-remap). */
    reason: "not_installed" | "not_running" | "denied" | "sandbox_unsupported";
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

export type EmbeddingSetup = {
    /** The `embedding.mode` of the config. A fresh config has `off`. */
    mode: "local" | "api-key" | "off";
    /** True when the embedder resolves from the config. */
    ready: boolean;
    /** `not_configured` when the embedder does not resolve, for the GUI to put in its own words, or `null`. */
    reason: "not_configured" | null;
    /** The same fault for the TUI and the CLI, with a remedy that can name a terminal command. A GUI does not show it. */
    message: string | null;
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
| `PATCH /api/v1/settings` | `SettingsPatch`, as today | 200 `ServerSettings`, as today, and then the server starts a boot attempt |
| `POST /api/v1/server/restart` | `{ mode: "now" \| "drain" }`, the body of the shutdown | 202 `ShutdownAccepted`, then the server starts its successor and stops |

The `embedding` step has no route of its own. A client sets `embedding` with `PATCH /api/v1/settings`: the GUI pre-selects the built-in local model (`{"embedding": {"mode": "local", "modelPath": <embeddingDefaults.builtinModelPath of GET /api/v1/settings>}}`) and shows `api-key` under the advanced part. The `embedder` step of the boot acquires a missing built-in model, the same as `inflexa setup --embeddings local`: a compiled binary copies its embedded asset with no network. The TUI offers the built-in local model. After a successful patch the server starts a boot attempt. The attempt does nothing in `starting` and in `ready`, thus a patch after `ready` still applies at the next server process.

`POST /api/v1/server/restart` applies the saved settings after `ready`. The server starts its successor process, then it stops in the `mode` of the body, the same as `POST /api/v1/server/shutdown`. The successor waits until the old process exits, then it binds the same port, writes a new discovery file with a new token, and boots. A client waits on `GET /api/v1/server`: it reads the discovery file again, and a new `startedAt` names the successor. The route works in each phase. A second restart or a shutdown during a stop gives the mode of the first stop, and it starts no second successor. A shutdown request or a stop signal during a restart ends the successor, which waits for the exit, thus the stop leaves no server (the Quit of the macOS app, decision D2) and leaves no handover file: the end of the successor also deletes a file that the exit already wrote. A successor that cannot start answers 500 `internal_error`, and the server does not stop.

The successor takes over the live browser sessions of its predecessor, thus a GUI tab keeps its cookie across the restart and waits on `GET /api/v1/server` (decision of Linus for C67, finding R1 of himmel#342). The handover:

- It carries only the SHA-256 digest of each session secret, never a secret or a cookie. A browser session has no expiry: it lives as long as the store of its server. A nonce is not handed over.
- The predecessor writes the file `<discovery file>.sessions` at the last step of a restart stop, after each chat turn ended: mode 0600, through a temporary file and a rename. The file holds the pid and the start token of the predecessor and the digests, at most the store limit.
- The successor reads the file only when it is the successor of that pid (`--after-pid`), after the exit of the predecessor. It deletes the file at the read, also when the content is not valid. The delete is an unlink, never recursive: a folder at the path stays, and the successor logs it. It reads only a regular file, not a link, a FIFO, or a device, of at most 16 KiB: the open refuses a link and does not wait on a FIFO, and the checks and the read use the open descriptor. It takes the digests only when the pid and the start token in the file equal the identity that the predecessor gave on the argv of the successor (`--after-pid`, `--after-start`). The successor cannot read the start token itself: the predecessor can exit before the successor starts to wait, and the token of a pid that exited is not known. A file of a different process, a file that does not parse, and an absent file give no session. The read runs after the bind of the port.
- A plain stop and a crash write no file. A server that starts with no `--after-pid` deletes no file and reads none.
- A successor that gives up leaves the file: its predecessor lives past the limit (and writes the file at its later exit), or the bind fails. The file holds digests only, mode 0600, and it names a process that exited, thus no later successor takes it. The next successor deletes it at its read.
- A successor that gets a stop signal during its load or its wait (the end of a cancelled restart) binds nothing, also when its predecessor exits during its shutdown: the wait gives the event loop one turn before its first look, thus the handler of a signal that came during the load runs first.
- The predecessor ends its own sessions and its sign-in nonces after it writes the file, and its process then exits.
- A digest does not give access: the server compares the digest of the presented cookie secret. The file has the same owner and mode as the discovery file, which holds the bearer token.

The errors:

- `PUT /setup/engine`: 400 `validation_error` for an unknown runtime. 409 `conflict` when the phase is `starting` or `ready`. 409 `conflict` while a Postgres job or a different engine selection runs. 409 `conflict` with the message of the engine and `details: EngineConflict` when it does not answer, or when it cannot run the sandbox (rootless Docker, userns-remap). A GUI shows `details.reason` in its own words, never the message. The 409 is a refusal of the request in the state of the machine, not a fault of the server.
- `POST /setup/postgres`: 400 `validation_error` for a bad field, or a port that is a reserved channel default. 409 `conflict` when the phase is `starting` or `ready`, when a Postgres job runs, or when no selected engine answers.

The body of `POST /setup/postgres` uses the `postgres` block of the setup answers. An absent field keeps its current value. An empty body keeps each current value. On a fresh data home, `{}` gives the defaults.

## Decisions

### The gate reads facts that exist, and writes nothing

The setup gate runs before each boot attempt:

- `engine`: the config selects a runtime. A fresh machine has no selection. Each machine that booted once has one, because the boot pins it. The gate does not probe the engine: a selected engine that does not answer fails the boot with `infra_unready`, as today. Thus an existing installation keeps its remedy, and the gate spawns no process.
- `postgres`: the compose file of the stack exists, and no Postgres job runs. Each machine that booted past its sign-in, or ran `inflexa setup`, has a compose file. No new marker file is necessary. A job that failed starts no boot attempt, thus the phase stays `setup_required`, and the clients offer the step again. A later boot request, also from `inflexa up` or `inflexa setup` after a repair in a terminal, runs the same compose steps, and a fault fails the boot with its message.
- `connection`: in `cliproxy` mode, a provider credential file exists. In `direct` mode the gate passes. A `models` block that is not valid also passes, because it resolves to the `cliproxy` default with a config error: the boot fails on it with `model_connection_invalid`, as today.
- `embedding`: the embedder resolves from the `embedding` config key, the same resolution as the boot. A fresh config has `off`, thus the step is missing (user decision C68).

Alternative: classify the boot error after the attempt (`sign_in_required` becomes `setup_required`). Rejected: the attempt writes the runtime pin and the proxy config before it fails. Also the GUI could not tell a fresh machine from a broken one.

Alternative: a marker file "setup done". Rejected: an existing installation has no marker, and each upgrade would ask for setup again.

### A Postgres job runs in the server, not in the boot

The Postgres job is a background job of the setup service. The route answers 202 at once. The job runs these steps: `settings` (save the answered fields, the same as the batch path), `compose_file`, `images` (pull the missing images of the stack with the byte progress of the boot: Postgres, SearXNG, and the proxy in `cliproxy` mode), `containers` (compose up), and `database` (wait for Postgres, make the database, install pgvector). At success the job starts a boot attempt. The job uses the resolved connection mode, the same as `inflexa setup`, thus in `cliproxy` mode compose up also writes the mount sources of the proxy and starts the proxy. A job can start in `setup_required` or in `failed`. The phase does not change while the job runs. A stop of the server ends the process, and a job step that runs in the engine continues there. The next start reads the gate again.

The phase stays `setup_required` while the job runs, and the gate counts `postgres` as missing. Thus a `POST /api/v1/server/boot` during the job cannot start a boot that races the compose up.

### The step logic is shared with `setup()`

Two functions move out of the body of `setup()` into `src/modules/infra/setup.ts`:

- `engineExecutor(rt)`: the sandbox fact of a ready engine, and the refusal of an engine that cannot run the sandbox. `setup()` keeps its fallback over each engine and its save position. The route calls `selectEngine(rt)`: the probe of the named engine with no fallback, `engineExecutor`, and the save.
- `provisionPostgresStack(rt, mode, conn, { force, start, onStep, onPullProgress })`: the Postgres steps after the settings. `force` pulls each image again, as `--force` does. `start: false` skips the containers and the database, as `--no-start` does. `force` still pulls with `start: false`. Without `--force`, setup now pulls the missing images before compose up, in place of the implicit pull of compose up. The settings step stays in the caller: `setup()` can prompt, and the route saves the answers with no prompt.

`setup()` calls them in its batch and interactive paths, with its spinner on `onStep`. The routes call them with the job progress. Thus the three front ends run one implementation.

### A boot again before `ready`, a restart after `ready`

`start()` starts an attempt from `setup_required` and from `failed`, and it does nothing while an attempt runs or after `ready`. A second runtime in one process is not possible (DBOS). The setup routes refuse a change in `starting` and in `ready` with 409 `conflict`, because the engine and the Postgres stack are in use then. A settings change after `ready` applies through the restart route (user decision C67).

The restart starts the successor first, as a detached `inflexa server start` child that carries the pid and the start token of the old server. The successor waits for the exit of that pid, with the stop limit of the mode, before it binds. Thus the old server keeps its port, its discovery file, and its runtime lock until it exits, and the successor finds them free. A successor that waits past the limit exits with a line in the server log.

### The sign-out

`logout()` of `src/modules/auth/logout.ts` gets a core, `deleteStoredSignIn`, that gives a `Result` and prints nothing. `inflexa auth logout` prints from it. The license gate gets `signOut()`: it deletes the sign-in through its sign-in options, sets `signed_out` with no notice, and ends each browser session. A device flow that started before the sign-out ends with no effect: the flow stores its sign-in only when no sign-out runs and none succeeded after its start. Its start counts from before the request to Auth0, thus a flow whose start ran during a sign-out shows no code. Neither count goes back. A sign-in that the person starts during a sign-out starts after it. After a sign-out that succeeded it starts a new flow, also when an older flow showed its code. After a failed one, the older flow that still shows its code stays the one flow. The sign-out also ends the sign-in nonces of `inflexa gui`, thus a link of before it opens no session. An activation that runs goes again after its current question, thus it reads the deleted credentials and settles at `signed_out`. A daily question that runs leaves the new state alone. The browser of the request then gets 401 on its next request. Only the bearer token gets a new sign-in link: the macOS app (issue #974) or `inflexa gui` makes it. A failed delete answers 500 and changes no license state and no browser session, except a flow that the person confirmed during the delete: it stored nothing, thus it ends at `signed_out` with a notice. The license key and the stored sign-in go each apart from the other, thus a file that went before the failure stays gone, and a new sign-out deletes the rest.

### The TUI

The TUI boot store gets the phase `setup` with the missing steps and the Postgres job. The poll treats `setup` as a settled phase, the same as `failed`: a tick follows the boot again only when the server is in a different phase. While a Postgres job runs, the store follows the server, the boot animation renders, and the header shows the step of the job. The TUI offers the first missing step with the dialogs that exist (no new design block):

- `engine`: a `SelectDialog` of the engines of `GET /api/v1/setup`, with the state of each. A choice sends `PUT /api/v1/setup/engine`.
- `postgres`: a `ConfirmDialog` for the default settings. The confirm sends `POST /api/v1/setup/postgres` with `{}`. A failed job offers the step again with its message.
- `connection`: the `sign_in` recovery that exists. `inflexa up` signs in, and it asks the server to boot.
- `embedding`: a `ConfirmDialog` for the built-in local model. The confirm sends `PATCH /api/v1/settings` with the mode `local` and the path of the built-in model.

The header shows `setup needed`.

### `inflexa up` and `inflexa setup`

`bootServerAfterUp` sends `POST /api/v1/server/boot` to a server in `setup_required` or `failed`. The handler of `inflexa setup` in `src/cli/index.ts` calls it after a run that succeeded, the same as `inflexa up`, because a module does not import the client side. Thus a managed customer can run `inflexa setup --yes` while the server waits in `setup_required`.

## Risks / Trade-offs

- [A compose file that a user deleted by hand makes the gate ask for the Postgres step again] → The step is idempotent: it writes the compose file and starts the stack that exists.
- [A config whose `runtime` value does not parse has no selection, thus the gate gives `setup_required` with `engine`] → Accepted: the engine step selects an engine that answers.
- [A change of the Postgres user, password, or database on an existing data folder] → The same as `inflexa setup` and `PATCH /api/v1/settings` today: Postgres applies them only at the first init of the volume.
- [`inflexa up` or `inflexa setup` in a terminal during a Postgres job of the server] → Accepted: each compose step is idempotent, and the two processes write the same compose file.
- [The engine probe spawns `<engine> info` for each engine in `GET /api/v1/setup`] → The probe has the timeout of the engine query. The GUI reads the status on its own edges, not in a tight poll. `GET /api/v1/server` does not probe.
- [A restart has a short window with no discovery file: the predecessor removes its file at its exit, and the successor writes its own after its next look (200 ms) and its bind] → Accepted: an `inflexa server stop` in that window finds no server and exits 0, and the successor then binds and boots. A stop before the exit of the predecessor cancels the restart. A marker file that `server stop` reads would close the window, and it costs more than the window is worth now.
- [A client of API version 3 cannot read a server of version 4] → The version check that exists refuses it with the stop-and-retry message.
- [The engine messages and the boot errors that existed before this change can name a terminal command] → The epic rule says that no message of the server tells a GUI user to run a terminal command. The messages that this change adds name the setup step. The messages that existed before are a follow-up for Linus.

## Migration Plan

No data migration. An existing installation has a runtime pin, a compose file, and a credential, thus its server boots as before.

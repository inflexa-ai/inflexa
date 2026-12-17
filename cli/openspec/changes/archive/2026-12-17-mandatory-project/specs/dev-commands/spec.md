## MODIFIED Requirements

### Requirement: The command surface is channel-gated at registration

The CLI SHALL register its dev/E2E commands — `chat` and `run` — only when the
development channel is active, so a production build's command surface is the product alone: bare
`inflexa`, `config`, `new`, `ls`, `resume`, `open`, `status`, `usage`, `source`, `serve`, `server`,
`gui`, `analysis`, `project`, `prov`, `repair`, `relocate`, `prune`, `upgrade`, `geo`, `auth`, `up`,
`down`, `setup`, `refs`, `sandbox`, `store`, and `sbom`. Gating SHALL happen at registration — an absent command: not
present in help, and invoking the name fails non-zero as an unrecognized argument (commander's root
default action accepts no positionals, so an unregistered name is rejected with an excess-argument
error) — never as a runtime refusal inside a registered command.

The local server and its `serve` and `server` commands SHALL be part of the production surface,
because each product client depends on the server. The dev commands SHALL be clients of the local
server, the same as the product commands: `chat` runs each turn through the server, and `run --status` reads the runs from the server. `run --plan` SHALL
be the one exception: it boots its own harness runtime, and the runtime lock of the machine refuses
it while a server holds the runtime.

#### Scenario: Production binary omits the dev commands

- **WHEN** a binary built with the `production` channel runs `--help` or invokes `chat`/`run`
- **THEN** the dev commands are absent from help and invoking them exits non-zero as an unrecognized argument

#### Scenario: The dev runtime keeps them

- **WHEN** the CLI runs from source (`bun run dev`)
- **THEN** `chat` and `run` are registered and behave per their own specs

#### Scenario: Production binary carries the server commands

- **WHEN** a binary built with the `production` channel runs `--help`
- **THEN** `serve` and `server` are present

#### Scenario: Production binary carries the browser sign-in command

- **WHEN** a binary built with the `production` channel runs `--help`
- **THEN** `gui` is present

#### Scenario: A dev command is a client of the server

- **WHEN** a developer runs `inflexa run --status` with no server running
- **THEN** the command starts the local server in the background, and asks it for the runs

#### Scenario: A plan replay keeps its own runtime

- **WHEN** a developer runs `inflexa run --plan <file>` while a local server holds the runtime
- **THEN** the boot of the command fails on the runtime lock, and no second runtime starts

### Requirement: The dev-only command surfaces live under one directory

These surfaces serve the dev channel alone, and each one MUST live under
`src/modules/harness/dev/`:

- the `chat` REPL, with the stdout printer that it builds
- the `run` launcher
- the status readers that only those commands call

The tree MUST then state the channel of a file. It states it beside the registration gate
at `src/cli/index.ts`, which already states it.

The dependency MUST run one way. A file under `dev/` can import product code, because a dev
surface is a consumer of the product. A product file MUST NOT import a path under `dev/`.

The gated registration block in `src/cli/index.ts` is the one sanctioned crossing. It reaches each
command action through the lazy `import()` that registration already uses. That call sits inside
`devCommandsEnabled()`, so a release build never evaluates it. Each other file outside `dev/` MUST
NOT import a path under it. That ban covers the static form and the dynamic form alike.

A lint rule MUST enforce that direction for the static form and the dynamic form alike, so the
boundary fails a build rather than a review. The rule MUST exempt the files under `dev/`. It MUST
NOT exempt the registration gate as a file: the gate keeps the guard against a static import, the
one form a release build would evaluate. The gate's lazy crossings are exempted one by one, each
with an inline directive that carries its reason. The rule MUST match the import string, not a
resolved path. A sibling reaches the directory as `./dev/<file>`, which a pattern anchored on the
full module path never matches.

A helper that both a product surface and a dev surface call MUST stay outside `dev/`, in the
module that owns its subject. A shared helper MUST NOT move into `dev/` because a dev
surface calls it. A dev-only helper MUST NOT stay outside `dev/` when no product file calls
it. When one file holds both kinds, that file MUST split on the channel line rather than
move whole.

This requirement is about location. It adds no gate, and it changes no behavior. The
channel gate stays at registration, per "The command surface is channel-gated at
registration".

#### Scenario: The dev surfaces sit under the dev directory

- **WHEN** a reader lists `src/modules/harness/`
- **THEN** the `chat` REPL and the `run` launcher are absent from that level
- **AND** `src/modules/harness/dev/` holds them

#### Scenario: Only the gated registry imports the dev directory

- **GIVEN** any file outside `src/modules/harness/dev/` other than `src/cli/index.ts`
- **WHEN** its imports are read
- **THEN** none of them resolves to a path under `src/modules/harness/dev/`

#### Scenario: The registry reaches the dev actions behind the gate

- **GIVEN** `src/cli/index.ts`
- **WHEN** its imports of `src/modules/harness/dev/` are read
- **THEN** each one is a lazy `import()` inside the `devCommandsEnabled()` block
- **AND** none is a top-level import that a release build would evaluate

#### Scenario: A helper with a product consumer stays outside

- **GIVEN** `planToDag`, which the plan card of the TUI imports
- **WHEN** the dev surfaces are homed under `dev/`
- **THEN** `planToDag` stays outside `dev/`
- **AND** the `chat` REPL imports it from there

#### Scenario: The lint rule refuses a product file's static import

- **GIVEN** a file under `src/` that is not in `dev/`, the registration gate included
- **WHEN** it declares a static import of a path under `src/modules/harness/dev/`
- **THEN** `bun run lint` reports a `no-restricted-imports` error naming the boundary
- **AND** the error fires for a sibling's `./dev/<file>` form and for a deep `../modules/harness/dev/<file>` form alike

#### Scenario: The lint rule refuses a product file's dynamic import

- **GIVEN** a file under `src/` that is not in `dev/`
- **WHEN** it calls `import()` with a path under `src/modules/harness/dev/` and carries no inline directive for that call
- **THEN** `bun run lint` reports a `no-restricted-imports` error naming the boundary

#### Scenario: The lint rule leaves the sanctioned traffic alone

- **GIVEN** a file under `src/modules/harness/dev/` that imports another file in that directory
- **WHEN** `bun run lint` runs
- **THEN** it reports no error for that import
- **AND** each lazy `import()` of the registration gate reports none either, because each carries an inline directive with its reason

#### Scenario: A mixed file splits on the channel line

- **GIVEN** one file that holds both a product export and a dev-only export
- **WHEN** the dev surfaces are homed under `dev/`
- **THEN** the product export stays outside `dev/`, and the dev-only export moves in
- **AND** neither part keeps a re-export shim at the old path

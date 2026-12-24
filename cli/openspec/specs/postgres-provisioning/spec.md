## Purpose

Provision, configure, self-heal, and lifecycle a local Postgres + pgvector container that backs the embedded harness. The CLI manages both CLIProxyAPI and Postgres as services in a Docker Compose stack on a shared network. The module lives at `src/modules/infra/` (the infrastructure module).

## Requirements

### Requirement: Postgres is provisioned via Docker Compose alongside the proxy

The CLI SHALL manage CLIProxyAPI (in cliproxy mode), Postgres, and SearXNG as services in a single Docker Compose file, generated into the CLI's data dir. The services SHALL share a network so inter-container communication uses service names rather than host port mapping. The Postgres service SHALL publish the configured port to `localhost` and SHALL persist its data directory under the CLI's data dir via a bind mount at `/var/lib/postgresql` (the PG 18+ parent mount). The SearXNG service SHALL be defined in every connection mode, per the SearXNG requirements of `searxng-provisioning`.

Every service image SHALL be pinned by version tag AND manifest digest (`<name>:<tag>@sha256:<digest>`), and NONE is user-overridable: the proxy as `eceasy/cli-proxy-api:v8.1.18@sha256:070b9b60b93edfb691a80b00335fda5822afd08e99cff5c26bdc36640d745f41`, Postgres as `pgvector/pgvector:0.8.5-pg18@sha256:12a379b47ad65289572ea0756efc11b7c241a6662833e8af7038cd3b73d647e0`, and SearXNG per its own requirement. A floating tag (`latest`, a bare major like `pg18`) SHALL NOT appear in the generated compose file: the launch gate's credential classifications are calibrated against verified proxy behavior, and an upstream push must never change that behavior under an unchanged install — the digest additionally makes a republished tag inert. Bumping a pin is a deliberate code change whose procedure (update tag+digest together, re-verify the launch-gate calibration points) is documented at the pin site.

#### Scenario: First-time provisioning creates the compose file and starts both services

- **WHEN** `inflexa setup` runs and no compose file exists
- **THEN** the CLI generates a `docker-compose.yml` in the data dir defining the mode's services — Postgres and SearXNG always, the proxy in cliproxy mode — on a shared network
- **AND** runs `{runtime} compose up -d` to start the services
- **AND** the Postgres container reports ready via `pg_isready`

#### Scenario: Existing running containers are reused

- **WHEN** `inflexa setup` runs and the containers are already running
- **THEN** the CLI does NOT recreate them and reports them already ready

#### Scenario: Stopped containers are started via compose

- **WHEN** `inflexa setup` runs and containers exist but are stopped
- **THEN** the CLI runs `compose up -d` which starts the existing containers without discarding data

#### Scenario: Provisioning uses the active runtime's compose subcommand

- **WHEN** the active runtime is `podman` and a compose command is issued
- **THEN** the command runs via `podman compose` (not `docker compose`)

#### Scenario: Pre-existing standalone containers are migrated

- **WHEN** containers with the same names exist but were created by individual `docker run` (not compose)
- **THEN** the CLI removes them before running `compose up -d` so compose can recreate them

#### Scenario: A new pin replaces a running proxy

- **GIVEN** a running proxy container of an earlier pin, and its credential files
- **WHEN** the gate runs with a new pin
- **THEN** compose makes the proxy container again on the new image, and the new proxy loads the credential files

#### Scenario: Neither image floats

- **WHEN** the compose file is generated in any mode or channel
- **THEN** every service image reference carries an explicit version tag and a manifest digest, and none is `latest` nor a bare major-version tag

### Requirement: Setup prompts for Postgres credentials and port

`inflexa setup` SHALL interactively prompt the user for Postgres username (default `inflexa`), password (default `inflexa`), and port (default: the channel-aware `env.postgresPort`) using `@clack/prompts` with `defaultValue` and `placeholder` so pressing Enter accepts the default. Only explicit choices SHALL be persisted to `config.json` under the `postgres` key. Because `config.json` is shared by both build channels, a port equal to EITHER channel's sibling default — production 28432 or dev 8434 — or to the former production default 8432, the *reserved* defaults, SHALL NOT be persisted, from either channel: freezing one channel's default there would override the other channel's default and re-create the very stack collision environment-aware defaults remove, and a frozen former default would keep an installation on the port it moved away from. A genuinely customized value (any non-reserved port, or a non-default host/user/password), by contrast, SHALL be persisted and therefore applies to BOTH channels — deliberate, per the per-field override contract; a user who customizes the port on a dual-build machine owns that cross-channel consequence. The persisted block SHALL be rebuilt from the prompted values (never merged over the previous block). Symmetrically, `resolvePostgresConfig` SHALL ignore a persisted port equal to a reserved default and fall back to THIS channel's sibling default, so a pin an earlier build froze self-heals on the first resolve from EITHER channel — not only when a setup re-run happens to land on the channel whose default the pin matches. A port that equals `INFLEXA_POSTGRES_PORT` SHALL NOT be persisted either. The prompted values SHALL be used in the generated compose file for this run regardless of what is persisted.

Every Postgres field SHALL be answerable (flags `--postgres-user`, `--postgres-password`, `--postgres-port`, `--postgres-database`, `--postgres-host`; file `postgres.{user,password,port,database,host}`): an answered field skips its prompt and is treated exactly as a typed value — the persist-only-explicit contract is unchanged, so an answer equal to its default persists nothing and the run still converges. Under batch resolution (`--yes` or non-TTY), unanswered fields SHALL resolve silently to the current resolution without persisting. An answered port equal to a RESERVED default SHALL be rejected during batch upfront validation — the interactive warn-and-use-once behavior would silently not persist the value, which automation cannot see; interactively that behavior is unchanged.

#### Scenario: Interactive terminal prompts for credentials

- **WHEN** `inflexa setup` runs on a TTY and reaches the Postgres step
- **THEN** the CLI prompts for username, password, and port showing the current/default value as placeholder
- **AND** pressing Enter accepts the default without typing

#### Scenario: Accepted defaults persist nothing

- **WHEN** the user accepts every prompted default
- **THEN** no `postgres` field is written to `config.json`, and each channel keeps resolving its own defaults

#### Scenario: A custom value is persisted and an accepted default is not

- **WHEN** the user enters a custom password but accepts the default port
- **THEN** `config.json` carries `postgres.password` and no `postgres.port`

#### Scenario: A frozen default is healed on re-accept

- **WHEN** `config.json` carries a `postgres.port` equal to a reserved default (frozen by an earlier setup) and the user re-runs setup accepting the prompted defaults
- **THEN** the persisted `postgres.port` is removed, and each channel resolves its own default port again

#### Scenario: A frozen default self-heals at resolve time from either channel

- **WHEN** `config.json` carries a `postgres.port` equal to a reserved default (e.g. the former production default 8432 frozen by an older build) and the CLI resolves the Postgres config on ANY channel — including the dev channel, whose default the pin does not equal — without a setup re-run
- **THEN** the reserved pin is ignored and the port resolves to that channel's own sibling default, so a dev developer is never dragged onto the production port and the collision cannot silently persist

#### Scenario: A frozen former production default moves to the new default

- **WHEN** `config.json` carries `postgres.port` 8432 and a production build resolves the Postgres config
- **THEN** the port resolves to 28432, and setup never writes 8432 back to `config.json`

#### Scenario: An answered field skips its prompt

- **WHEN** `inflexa setup --postgres-password s3cret` runs on a TTY without `--yes`
- **THEN** the password prompt is skipped (the answer is the value) and the username and port prompts still run

#### Scenario: Batch unanswered fields resolve silently

- **WHEN** `inflexa setup --yes` runs with no Postgres answers
- **THEN** the current resolution is used without prompting and nothing is persisted

#### Scenario: A reserved-port answer fails batch validation

- **WHEN** `inflexa setup --yes --postgres-port 8432` runs
- **THEN** setup fails during upfront validation naming the reserved defaults, before any container work

#### Scenario: Prompted values are used in compose file

- **WHEN** the user enters custom credentials during setup
- **THEN** the generated compose file uses those credentials as the `POSTGRES_USER`, `POSTGRES_PASSWORD`, and published port

### Requirement: Connection defaults, all per-field overridable

The CLI SHALL default database `inflexa`, user `inflexa`, password `inflexa`, host-published port `28432` in production and `8434` in dev. Every connection field — host, port, database, user, password — SHALL be individually overridable through the `postgres` key in `config.json`. In a dev build, `INFLEXA_POSTGRES_PORT` SHALL replace the port, also when `config.json` sets one. Missing or partial config SHALL fall back per-field to these defaults and SHALL NOT fail boot. The image (`pgvector/pgvector:pg18`) is NOT user-overridable via config.

#### Scenario: Defaults when no config exists

- **WHEN** the config file has no `postgres` key
- **THEN** the resolved connection uses database `inflexa`, user `inflexa`, password `inflexa`, and the port of the channel (`28432` in production)

#### Scenario: Partial override keeps unset defaults

- **WHEN** the config file sets only `postgres.port` to `5433`
- **THEN** the resolved connection uses port `5433` and the default database, user, and password

#### Scenario: Explicit full override is honored

- **WHEN** the config file sets `postgres.{host,port,database,user,password}` to custom values
- **THEN** every one of those custom values is used in place of the defaults

### Requirement: The configured database exists at every gate

The image makes `POSTGRES_DB` only when it runs `initdb` on an empty data
directory. Thus at each gate, after the container is ready and before the
pgvector install, the CLI MUST make sure that the configured database exists.
The CLI reads `pg_database` in the `postgres` database through `psql` in the
container. If the configured database is not there, the CLI runs
`CREATE DATABASE` with the quoted name. A lost connection gets a retry with the
30 s bound of the pgvector install. An "already exists" error is a success.

#### Scenario: A new database name on a cluster with data

- **GIVEN** a Postgres data directory that holds the database `inflexa` only
- **AND** a config that names the database `inflexa_e2e`
- **WHEN** `inflexa setup` or the launch-time gate runs
- **THEN** the CLI makes the database `inflexa_e2e` before the pgvector install

### Requirement: pgvector is self-installed and verified at every gate

The CLI SHALL run `CREATE EXTENSION IF NOT EXISTS vector` in the configured database at every gate — both `inflexa setup` (after the container is ready) and the launch-time gate. The statement SHALL retry on transient connection failures (e.g. the PG Docker entrypoint's init-phase fast shutdown killing the connection) with a bounded timeout (30s). Permanent failures (missing extension files, privilege denied) SHALL fail immediately with an actionable error.

#### Scenario: Setup-time install succeeds

- **WHEN** `inflexa setup` runs and the Postgres container reports ready via `pg_isready`
- **THEN** the CLI runs `CREATE EXTENSION IF NOT EXISTS vector` via `docker exec psql`
- **AND** on success reports Postgres ready and continues

#### Scenario: Init-phase race absorbed by retry

- **WHEN** the first `CREATE EXTENSION` attempt hits the PG Docker entrypoint's init-phase fast shutdown
- **THEN** the CLI retries after a short interval and succeeds when the real server starts

#### Scenario: Extension install fails because extension files are absent

- **WHEN** `CREATE EXTENSION IF NOT EXISTS vector` fails because the pgvector files are not present
- **THEN** the CLI does NOT retry and exits with an actionable error naming the image

### Requirement: `inflexa setup` provisions Postgres alongside the proxy

`inflexa setup` SHALL provision Postgres as a step after the existing proxy provisioning step. The setup flow uses `@clack/prompts` throughout — `intro`/`outro` framing, `select` for provider picker, `spinner` for progress, `note` for summaries, `log.*` for status messages. The existing `--force` flag SHALL re-pull images via `compose pull`. The existing `--no-start` flag SHALL skip `compose up -d`. A `--no-postgres` flag SHALL skip the Postgres step entirely.

#### Scenario: Default setup provisions proxy then Postgres

- **WHEN** `inflexa setup` runs with no flags
- **THEN** the proxy is configured first, then the user is prompted for Postgres credentials, then `compose up -d` starts both services, then a next-steps note box names both endpoints

#### Scenario: `--force` re-pulls both images

- **WHEN** `inflexa setup --force` runs
- **THEN** both images are re-pulled via `compose pull` even if cached

#### Scenario: `--no-start` skips container starts

- **WHEN** `inflexa setup --no-start` runs
- **THEN** configs are written and compose file generated but `compose up -d` is not run

#### Scenario: `--no-postgres` skips only the Postgres step

- **WHEN** `inflexa setup --no-postgres` runs
- **THEN** the proxy is provisioned normally and the Postgres step is skipped

### Requirement: Auth URL is extracted and copied to clipboard

During provider authentication, the CLI SHALL capture the auth container's stdout/stderr (running without `-t` since `--no-browser` needs no PTY), extract the OAuth URL, copy it to the system clipboard, and print it as a plain unwrapped line (not inside a bordered box) so it is easily selectable. The OAuth URL MUST be the authorization request of the provider: its https endpoint, exactly one client id, and exactly one redirect to its callback port. A caller of the callback port can print a different URL into the output.

When `SSH_CONNECTION` is set and the provider has a callback port, the CLI SHALL show the `ssh -L` command for the callback port in a note box before the URL. The command SHALL name the user of the session and the address from `SSH_CONNECTION`. The CLI SHALL NOT show the tunnel command of the container, because that command names `root` and the address of the container.

The login container runs with `--no-browser`, thus the provider login never launches a browser, whatever the browser setting (`INFLEXA_BROWSER`, or the config key `browser`) says.

When the provider has a callback port and stdin is a terminal, the CLI SHALL accept a pasted callback URL while it waits. The person copies the URL from the address bar of the browser after the redirect fails. The CLI SHALL send the same `GET` request to `127.0.0.1:<callback port>` of this machine, where the container publishes the port. The container gets no stdin, so that only the CLI reads the terminal.

When the container exits with a code that is not 0, the CLI SHALL print the tail of the container output. When the output says that the callback port is in use, the message SHALL name the port.

The proxy exits 0 also when its login fails. Thus a login MUST count as a success only when the container exits 0, its output names the credential file that it saved, and that file is a `*.json` regular file in the credential folder that is new or that a save replaced during the login. Each other exit 0 is a failed login: the CLI SHALL print the tail of the container output. The tail MUST hold no control character, no format character, and no line separator, because each local process can reach the callback port and put bytes into the output.

#### Scenario: Auth URL is captured and copied

- **WHEN** the auth container prints an OAuth URL
- **THEN** the URL is extracted, copied to clipboard, and printed as a plain indented line

#### Scenario: A printed URL of a different host is not shown

- **WHEN** the output of the auth container has a URL of a different host, client, or redirect before the OAuth URL
- **THEN** the CLI shows and copies the OAuth URL only

#### Scenario: SSH tunnel command is shown for a session through SSH

- **GIVEN** `SSH_CONNECTION` is set
- **WHEN** the auth container prints an OAuth URL for a provider with a callback port
- **THEN** the `ssh -L` command for the callback port is shown in a note box before the auth URL

#### Scenario: A pasted callback URL completes the sign-in

- **GIVEN** the browser of the person cannot reach the callback port
- **WHEN** the person pastes the URL from the address bar into the terminal
- **THEN** the CLI sends the request to the callback port of this machine, and the login container completes the sign-in

#### Scenario: A printed saved line does not make a success

- **GIVEN** a credential file of an earlier login in the credential folder
- **WHEN** the login container exits 0, and its output names that file, but the login did not save it again
- **THEN** the login fails, and the CLI records no connection

#### Scenario: The callback port is in use

- **WHEN** the engine cannot publish the callback port, because a different process holds it
- **THEN** the CLI prints the exit code, names the port, and prints the output of the engine

#### Scenario: A login that writes no credential fails

- **WHEN** the login container exits 0, and its output names no saved credential file in the credential folder
- **THEN** the login fails with the tail of the container output, and the CLI records no connection

### Requirement: Launch-time gate self-heals the Postgres substrate

A launch-time function SHALL run before any code path that integrates the harness. The gate is self-healing: when the substrate is missing or stopped, the gate SHALL provision it transparently. The gate SHALL generate the compose file if needed, ensure every bind-mount source exists with the correct type (per the infra-state-resilience mount-source integrity requirement), run `compose up -d`, wait for `pg_isready`, and run the pgvector self-install (with retry). The gate SHALL surface progress messages while it works. The gate SHALL only exit non-zero when self-healing itself fails.

#### Scenario: First launch with no containers auto-provisions

- **WHEN** the launch-time gate runs, no compose file or containers exist, and the runtime is ready
- **THEN** the gate generates the compose file with default credentials, ensures the mount sources, runs `compose up -d`, waits for `pg_isready`, runs the vector self-install, and proceeds

#### Scenario: Stopped containers are auto-started

- **WHEN** the launch-time gate runs and containers exist but are stopped
- **THEN** the gate runs `compose up -d`, waits for ready, runs the vector self-install, and proceeds

#### Scenario: Ready containers proceed without side effects

- **WHEN** the launch-time gate runs and containers are already running
- **THEN** the gate runs the vector self-install (a no-op when already present) and proceeds without restarting

### Requirement: Container lifecycle outlives a CLI session

The containers SHALL be configured with `restart: unless-stopped` in the compose file, so they outlive any single CLI invocation and survive host reboots (when the runtime has a daemon). The CLI SHALL NOT stop containers on shutdown.

#### Scenario: Second launch skips recreate

- **WHEN** a second CLI launch runs the readiness gate and containers are already running
- **THEN** no recreate is attempted and launch proceeds

### Requirement: Container names are environment-aware

The ENTIRE stack identity SHALL be environment-aware, determined by `env.isDevelopment` (derived from the baked `INFLEXA_BUILD_CHANNEL` — `isDevelopment` is true unless the `production` channel was baked in, never keyed on `NODE_ENV`): container and network names (`inflexa-` prefix in production, `inflexa-dev-` in dev, or the name that `INFLEXA_STACK_NAME` gives in dev), the published host ports (production: proxy 28433, postgres default 28432, SearXNG 28437; dev: proxy 8318, postgres default 8434, SearXNG 28438, each of them replaceable through an environment variable in dev), the generated compose file path, and the host-side mount sources (the CLIProxyAPI config + credential dir, the Postgres data dir, and the SearXNG settings file). The local server is a host listener, not a published container port: its port SHALL be channel-aware on the same signal (production 28431, dev 8436, or `INFLEXA_SERVER_PORT` in dev), and so SHALL its discovery file and its log. Production paths SHALL be identical to their historical values. The production ports SHALL be one block, 2843x, that common development tools do not use; an existing install moves to them at its next start, with its data (see the requirement `An existing installation moves to the production ports`). The production and dev defaults SHALL NOT collide with each other. This prevents a developer's `bun run dev` stack from colliding with an installed binary's stack in ANY shared resource: a port bind, a compose file one build regenerates against the other, a Postgres data dir, a server discovery file whose token a client of the other channel would send, or — most dangerously — a shared provider credential file, which two independently-refreshing proxies would corrupt through OAuth refresh-token rotation. Under each channel's defaults — and under any explicit override the user picks that does not itself collide — the two stacks SHALL be able to run simultaneously. Two dev stacks SHALL be able to run simultaneously too, when each has its own ports, its own `INFLEXA_STACK_NAME`, and its own data home and config home (`XDG_DATA_HOME`, `XDG_CONFIG_HOME`). Two stacks that share the data home are refused (see the requirement `Two stacks do not share a data root`). The one exception is by design: an explicitly persisted `postgres.port` applies to BOTH channels (per the per-field override contract) and so reintroduces contention on that single port — a consequence the customizing user owns.

#### Scenario: Dev container names

- **WHEN** the CLI runs in dev mode
- **THEN** container names are `inflexa-dev-cliproxy`, `inflexa-dev-postgres`, and `inflexa-dev-searxng`, and the network is `inflexa-dev`

#### Scenario: Production container names

- **WHEN** the CLI runs as a compiled binary
- **THEN** container names are `inflexa-cliproxy`, `inflexa-postgres`, and `inflexa-searxng`, and the network is `inflexa`

#### Scenario: Dev and production stacks run simultaneously

- **WHEN** an installed binary's stack is up and `bun run dev` brings up the dev stack, with no `postgres.port` persisted to the shared `config.json` (each channel resolving its own default port)
- **THEN** both stacks run concurrently — no port contention, and neither reads nor writes the other's compose file, proxy config, credential dir, Postgres data dir, or SearXNG settings file

#### Scenario: Dev and production servers run simultaneously

- **WHEN** a production local server runs and a dev local server starts
- **THEN** the two bind different ports, and each client reads the discovery file of its own channel only

#### Scenario: Production paths are unchanged and the ports are the 2843x block

- **WHEN** the CLI runs as a compiled binary
- **THEN** every stack path is identical to its historical value, the published ports are the ports of the 2843x block (28433, 28432, and 28437), and existing credentials and data are picked up as-is

#### Scenario: A dev stack never touches the production credential

- **WHEN** the dev launch gate needs a provider credential and only the production credential dir holds one
- **THEN** the dev flow treats itself as not authenticated and drives its own sign-in into the dev credential dir, leaving the production credential file unread and unwritten

### Requirement: `inflexa up` starts the infrastructure containers

`inflexa up` MUST run the gate of the server boot (`ensureProxyReady`), with the login prompt on a terminal. In cliproxy mode, the gate writes the proxy config before the engine runs. Then it signs in when no credential exists. The gate MUST then generate the compose file for the connection mode, pull the missing images, and start each compose-managed container, SearXNG included in every mode. Each bind-mount source MUST exist with the correct type before the compose step, per the mount-source integrity requirement of infra-state-resilience, the SearXNG settings file included. In cliproxy mode, the gate then probes the live credential, and on a terminal it offers the re-login, per `cliproxy-credential-health`.

The command MUST be idempotent. A failure MUST print the reason and exit with code 1. After a success, the command MUST print the proxy URL and the Postgres port, and ask a failed server to boot again, per `local-server`.

#### Scenario: Start containers from a clean state

- **WHEN** `inflexa up` runs and no containers are running
- **THEN** the compose file is generated (if missing) and `compose up -d` starts the services of the mode, SearXNG included
- **AND** the command prints the proxy URL and Postgres port

#### Scenario: `up` with no proxy config provisions it first

- **WHEN** `inflexa up` runs in cliproxy mode and the proxy config file does not exist
- **THEN** the proxy config is written before `compose up -d`, and no directory is manufactured at the config file's path

#### Scenario: `up` signs in on a terminal

- **GIVEN** cliproxy mode and no provider credential on disk
- **WHEN** the person runs `inflexa up` in a terminal
- **THEN** the command offers the provider sign-in before it starts the containers

#### Scenario: `up` with no terminal and no credential

- **GIVEN** cliproxy mode and no provider credential on disk
- **WHEN** `inflexa up` runs with no terminal
- **THEN** the command prints that `inflexa up` in a terminal signs in, and it exits with code 1

### Requirement: `inflexa down` stops the infrastructure containers

`inflexa down` SHALL stop and remove all compose-managed containers, SearXNG included, the shared network, and the container of the data reader. With `--delete-data`, it SHALL also delete the Postgres data directory and the proxy credentials directory, but only after the user types exactly "I understand" at a confirmation prompt. Non-interactive terminals SHALL decline the destructive confirmation.

`inflexa down` stops the Postgres of a live local server, which is the backend of each client. Thus it SHALL refuse while a local server runs, before any prompt and before any container work. It SHALL refuse in each of these cases:

- The discovery file of the channel names a server that answers.
- The discovery file names a process that lives but does not answer.
- No live discovery file exists, but a listener answers on the server port of the channel.

The refusal SHALL name `inflexa server stop` as the remedy.

#### Scenario: Stop containers

- **WHEN** `inflexa down` runs
- **THEN** `compose down` stops the compose-managed containers, SearXNG included, and removes the shared network

#### Scenario: A reader of a killed server

- **GIVEN** a container of the data reader that a killed server left
- **WHEN** `inflexa down` runs
- **THEN** the container of the data reader is removed

#### Scenario: Delete data with confirmation

- **WHEN** `inflexa down --delete-data` runs and the user types "I understand"
- **THEN** the containers are stopped, the Postgres data directory is deleted, and the proxy credentials directory is deleted

#### Scenario: Delete data rejected

- **WHEN** `inflexa down --delete-data` runs and the user does NOT type "I understand"
- **THEN** no data is deleted and the command aborts

#### Scenario: A running server refuses the stop

- **GIVEN** a local server that runs
- **WHEN** `inflexa down` runs
- **THEN** the command exits non-zero, names `inflexa server stop`, and no container stops

### Requirement: Settings TUI exposes Postgres fields

The settings TUI SHALL expose a Postgres section covering `host`, `port`, `database`, `user`, `password`. The settings are keys of the local server: the TUI SHALL read them from the server and save each edit through the server, which persists it to `config.json`. The server SHALL send the resolved connection, and in place of the password only whether the config holds one. Thus `host`, `port`, `database`, and `user` SHALL be visible in clear text and editable, and the password SHALL be write-only: an entered password replaces the stored one, and no entry keeps it. A saved change SHALL apply at the next boot of the runtime of the server, except a port while `INFLEXA_POSTGRES_PORT` is set: the variable wins. There SHALL be no `mode` or `image` fields.

#### Scenario: Editing a field persists to config

- **WHEN** the user edits `postgres.port` to `5433` in settings and saves
- **THEN** the value is written to `config.json` and is the resolved port at the next boot of the server runtime

#### Scenario: The stored password never reaches the screen

- **GIVEN** a config that holds a Postgres password
- **WHEN** the settings screen shows the Postgres section
- **THEN** the screen shows that a password is set, and never shows the password itself

#### Scenario: An untouched password stays

- **GIVEN** a config that holds a Postgres password
- **WHEN** the user saves a change to `postgres.port` and enters no password
- **THEN** the config keeps the stored password

### Requirement: Paths appear in the help table

The `--help` output SHALL list the Postgres data directory and the compose file path in its Paths/Environment table, alongside the existing proxy paths.

#### Scenario: Postgres data dir surfaced in help

- **WHEN** the user runs `inflexa --help`
- **THEN** the Paths table contains rows for the Postgres data directory and the Docker Compose file

### Requirement: A dev stack can take its ports and its name from the environment

A dev build MUST read the host ports of the stack from `INFLEXA_CLIPROXY_PORT`, `INFLEXA_POSTGRES_PORT`, and `INFLEXA_SEARXNG_PORT`. It MUST read the name of the stack from `INFLEXA_STACK_NAME`, and the port of the local server from `INFLEXA_SERVER_PORT` (see the `local-server` spec). The name MUST be the compose project name, the prefix of the container names, the network name, and the prefix of the Postgres volume name. A variable that is not set, or is empty, MUST leave the default of the dev channel: proxy 8318, Postgres 8434, SearXNG 28438, and the name `inflexa-dev`. A production build MUST NOT read or check the variables, also when a value is bad. A port MUST be a whole number from 1 to 65535. A name MUST match `^[a-z0-9][a-z0-9_-]*$` and hold at most 64 characters. A variable MUST NOT take a value of the production stack: the name `inflexa`, or a production port (28433, 28432, 28437, 28431). A dev stack with a production value would take the containers or a port of the production stack, and the compose file of the dev build cannot see the owner mark of the production stack. The error for a value of more than 64 characters, in any of the five variables, MUST show only the first 64 characters and the length. A value of any of the five variables that does not obey MUST stop each command with an error that names the variable. The system MUST NOT use the default instead, because the default name makes compose replace the containers of the stack that uses it.

#### Scenario: No variable leaves the dev defaults

- **WHEN** a dev build runs and none of the variables is set
- **THEN** the ports are 8318, 8434, and 28438, and the container names are `inflexa-dev-cliproxy`, `inflexa-dev-postgres`, and `inflexa-dev-searxng`

#### Scenario: The variables set the ports and the name

- **WHEN** a dev build runs with `INFLEXA_CLIPROXY_PORT=9418`, `INFLEXA_POSTGRES_PORT=9534`, `INFLEXA_SEARXNG_PORT=29538`, and `INFLEXA_STACK_NAME=inflexa-b`
- **THEN** the generated compose file has the project name `inflexa-b`, the containers `inflexa-b-cliproxy`, `inflexa-b-postgres`, and `inflexa-b-searxng`, the network `inflexa-b`, and the published ports 9418, 9534, and 29538

#### Scenario: Two stacks run at the same time and stop alone

- **WHEN** two clones start their stacks with different ports and names
- **THEN** both stacks run at the same time, and `inflexa down` in one clone leaves the containers of the other clone running

#### Scenario: A production build ignores the variables

- **WHEN** a production build runs with the variables set
- **THEN** the ports are 28433, 28432, and 28437, and the names are `inflexa-cliproxy`, `inflexa-postgres`, and `inflexa-searxng`

#### Scenario: A production build does not check the variables

- **WHEN** a production build runs with `INFLEXA_STACK_NAME=Bad Name`
- **THEN** the command runs, and the names are the production names

#### Scenario: A bad value stops the command

- **WHEN** a dev build runs with `INFLEXA_POSTGRES_PORT=70000` or `INFLEXA_STACK_NAME=Bad Name`
- **THEN** the command stops with an error that names the variable, and no container is changed

#### Scenario: A production value is refused

- **WHEN** a dev build runs with `INFLEXA_STACK_NAME=inflexa` or `INFLEXA_POSTGRES_PORT=28432`
- **THEN** the command stops with an error that names the variable and says that the value belongs to the production stack

### Requirement: The proxy publishes its host port over a fixed container port

The proxy container MUST listen on a fixed port of the channel: 8317 in production and 8318 in dev, whatever the host port is. The compose file MUST publish the host port over that container port. Thus a config file of the proxy that an earlier run wrote stays valid when the host port changes, by `INFLEXA_CLIPROXY_PORT` or by a new production default.

#### Scenario: A custom host port keeps the container port

- **WHEN** a dev build runs with `INFLEXA_CLIPROXY_PORT=9418`
- **THEN** the compose file publishes `127.0.0.1:9418:8318`, the config file of the proxy names port 8318, and the in-container probe uses port 8318

#### Scenario: The production host port moves over the same container port

- **GIVEN** a proxy config file that an earlier production build wrote with `port: 8317`
- **WHEN** a production build generates the compose file
- **THEN** the compose file publishes `127.0.0.1:28433:8317`, and the config file stays as it was

### Requirement: Two stacks do not share a data root

The system MUST refuse to write the compose file, and MUST refuse `inflexa down`, when the compose file of the data root declares a project name that differs from the stack name of the process. The error MUST name the compose file, both names, and the two ways out: a separate data home and config home, or the stop of the old stack followed by the delete of the compose file. The refusal MUST come before a provider sign-in, and `inflexa setup`, `inflexa up`, and `inflexa down` MUST refuse before their first write or transfer. A missing file, or a file with the same name, MUST NOT be refused. The system writes the name as one top-level `name: <stack>` line. Thus a file with no such line, or with a different spelling of the `name` key, MUST be refused, because its owner is not known. A file that the system cannot read for a different reason MUST be refused, because its owner is not known. A file that is not a regular file, or that holds more than 64 KiB, MUST be refused without a read of its content, with the advice to delete it. The system MUST give the compose file mode 0600 at each write, because it holds the Postgres password. The error MUST give the path of the file with each control character escaped. Two stacks that share a data root share one Postgres data directory and one proxy credential directory, and two proxies on one credential directory corrupt its OAuth refresh token.

#### Scenario: A second stack on the data root of the first stack is refused

- **GIVEN** a compose file in the data root whose project name is `inflexa-a`
- **WHEN** a dev build with `INFLEXA_STACK_NAME=inflexa-b` writes the compose file or runs `inflexa down`
- **THEN** the command stops with an error that names the file and both names, and the file and the containers stay as they were

#### Scenario: The same name and a missing file pass

- **WHEN** the compose file names the stack of the process, or the file does not exist
- **THEN** the write and `inflexa down` run

#### Scenario: A compose file with no recognized name line is refused

- **WHEN** the compose file has no top-level `name: <stack>` line, for example `name:<tab>inflexa-a` or no `name` key
- **THEN** the write, `inflexa down`, and `inflexa setup` stop with an error that names the file, and the file and the containers stay as they were

#### Scenario: An unreadable compose file is refused

- **WHEN** the compose file exists, but the system cannot read it
- **THEN** the write, `inflexa down`, and `inflexa setup` stop with an error that names the file, and the file and the containers stay as they were

#### Scenario: Setup refuses before its first write

- **GIVEN** a compose file in the data root whose project name is `inflexa-a`
- **WHEN** a dev build with `INFLEXA_STACK_NAME=inflexa-b` runs `inflexa setup`
- **THEN** setup stops before it writes `config.json` or starts a transfer

### Requirement: The Postgres port of the environment wins over the config file

When `INFLEXA_POSTGRES_PORT` is set in a dev build, `resolvePostgresConfig` MUST use its value, also when `postgres.port` of `config.json` is set. A port that comes from the variable MUST NOT be written to `config.json` by `inflexa setup` or by a write of the settings.

#### Scenario: The variable wins over the file

- **WHEN** `INFLEXA_POSTGRES_PORT` is `9534` and `config.json` sets `postgres.port` to `5433`
- **THEN** the resolved Postgres port is `9534`

#### Scenario: A port typed at setup does not change the variable

- **WHEN** `INFLEXA_POSTGRES_PORT` is `9534` and the person types `9600` at the setup prompt
- **THEN** setup uses `9600` for the compose file of this run, and the next resolve gives `9534` again

#### Scenario: Setup does not persist the port of the variable

- **WHEN** `inflexa setup` accepts the prompted port while `INFLEXA_POSTGRES_PORT` is `9534`
- **THEN** `config.json` carries no `postgres.port`

### Requirement: An existing installation moves to the production ports

An installation that a production build with the former ports set up (server 8431, Postgres 8432, proxy 8317) MUST move to the production ports at the next start of the stack by a new build, with no step for the person. A start of the stack is the boot of the server, `inflexa up`, and `inflexa setup`. The start MUST regenerate the compose file with the new host ports and recreate each container whose published port changed. The Postgres data MUST stay: the same data directory or named volume, with each database and row kept. In a production build, `inflexa up` and `inflexa setup` MUST refuse, before their first write, while a live server holds a port other than the server port of the build: that server uses the former ports, and a move of the containers under it breaks its work. The error MUST name the pid and the port of that server, and tell the person to stop it first. A discovery file that cannot be read, or that names a server of a different host, MUST also stop the command, with an error that names the file. A dev build and a client under `INFLEXA_SERVER_FILE` MUST NOT do this check.

#### Scenario: The next start moves the containers and keeps the data

- **GIVEN** a production stack in `cliproxy` mode that runs on the former ports, with data in Postgres, and no live server
- **WHEN** a production build of the new version starts the stack
- **THEN** the proxy publishes 28433 and Postgres publishes 28432, and Postgres holds the same data

#### Scenario: A direct connection moves Postgres only

- **GIVEN** a production stack in `direct` mode on the former ports
- **WHEN** a production build of the new version starts the stack
- **THEN** Postgres publishes 28432, and the compose file defines no proxy

#### Scenario: A server on the former port stops the command

- **GIVEN** a live server of the former version that holds port 8431
- **WHEN** a production build of the new version runs `inflexa up` or `inflexa setup`
- **THEN** the command stops with an error that names the pid and port 8431 and says to run `inflexa server stop` first, and no container changes

#### Scenario: A discovery file of a different host stops the command

- **GIVEN** a discovery file that names a server of a different host
- **WHEN** a production build runs `inflexa up` or `inflexa setup`
- **THEN** the command stops with an error that names the file and the host

#### Scenario: A stale discovery file does not stop the command

- **GIVEN** a discovery file that names port 8431 and a dead process, and a different program that answers on 8431
- **WHEN** a production build runs `inflexa up`
- **THEN** the command runs

#### Scenario: A dev build does not check the port of the server

- **GIVEN** a live dev server on a port other than the server port of the build
- **WHEN** a dev build runs `inflexa up`
- **THEN** the command does not stop for that server

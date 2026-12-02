## ADDED Requirements

### Requirement: A dev stack can take its ports and its name from the environment

A dev build MUST read the host ports of the stack from `INFLEXA_CLIPROXY_PORT`, `INFLEXA_POSTGRES_PORT`, and `INFLEXA_SEARXNG_PORT`. It MUST read the name of the stack from `INFLEXA_STACK_NAME`, and the port of the local server from `INFLEXA_SERVER_PORT` (see the `local-server` spec). The name MUST be the compose project name, the prefix of the container names, the network name, and the prefix of the Postgres volume name. A variable that is not set, or is empty, MUST leave the default of the dev channel: proxy 8318, Postgres 8434, SearXNG 28438, and the name `inflexa-dev`. A production build MUST NOT read or check the variables, also when a value is bad. A port MUST be a whole number from 1 to 65535. A name MUST match `^[a-z0-9][a-z0-9_-]*$` and hold at most 64 characters. A variable MUST NOT take a value of the production stack: the name `inflexa`, or a production port (8317, 8432, 28437, 8431). A dev stack with a production value would take the containers or a port of the production stack, and the compose file of the dev build cannot see the owner mark of the production stack. The error for a value of more than 64 characters, in any of the five variables, MUST show only the first 64 characters and the length. A value of any of the five variables that does not obey MUST stop each command with an error that names the variable. The system MUST NOT use the default instead, because the default name makes compose replace the containers of the stack that uses it.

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
- **THEN** the ports are 8317, 8432, and 28437, and the names are `inflexa-cliproxy`, `inflexa-postgres`, and `inflexa-searxng`

#### Scenario: A production build does not check the variables

- **WHEN** a production build runs with `INFLEXA_STACK_NAME=Bad Name`
- **THEN** the command runs, and the names are the production names

#### Scenario: A bad value stops the command

- **WHEN** a dev build runs with `INFLEXA_POSTGRES_PORT=70000` or `INFLEXA_STACK_NAME=Bad Name`
- **THEN** the command stops with an error that names the variable, and no container is changed

#### Scenario: A production value is refused

- **WHEN** a dev build runs with `INFLEXA_STACK_NAME=inflexa` or `INFLEXA_POSTGRES_PORT=8432`
- **THEN** the command stops with an error that names the variable and says that the value belongs to the production stack

### Requirement: The proxy publishes its host port over a fixed container port

The proxy container MUST listen on the cliproxy port of the channel default (8317 in production and 8318 in dev), whatever `INFLEXA_CLIPROXY_PORT` says. The compose file MUST publish the host port over that container port. Thus a config file of the proxy that an earlier run wrote stays valid when the host port changes. A compose file that uses no variable MUST publish the same ports and name the same containers as before this requirement.

#### Scenario: A custom host port keeps the container port

- **WHEN** a dev build runs with `INFLEXA_CLIPROXY_PORT=9418`
- **THEN** the compose file publishes `127.0.0.1:9418:8318`, the config file of the proxy names port 8318, and the in-container probe uses port 8318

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

## MODIFIED Requirements

### Requirement: Container names are environment-aware

The ENTIRE stack identity SHALL be environment-aware, determined by `env.isDevelopment` (derived from the baked `INFLEXA_BUILD_CHANNEL` — `isDevelopment` is true unless the `production` channel was baked in, never keyed on `NODE_ENV`): container and network names (`inflexa-` prefix in production, `inflexa-dev-` in dev, or the name that `INFLEXA_STACK_NAME` gives in dev), the published host ports (production: proxy 8317, postgres default 8432, SearXNG 28437; dev: proxy 8318, postgres default 8434, SearXNG 28438, each of them replaceable through an environment variable in dev), the generated compose file path, and the host-side mount sources (the CLIProxyAPI config + credential dir, the Postgres data dir, and the SearXNG settings file). The local server is a host listener, not a published container port: its port SHALL be channel-aware on the same signal (production 8431, dev 8436, or `INFLEXA_SERVER_PORT` in dev), and so SHALL its discovery file and its log. Production paths and ports SHALL be identical to their historical values, so existing installs are untouched; the SearXNG port is new, and its production and dev defaults SHALL NOT collide with each other or with the historical set. This prevents a developer's `bun run dev` stack from colliding with an installed binary's stack in ANY shared resource: a port bind, a compose file one build regenerates against the other, a Postgres data dir, a server discovery file whose token a client of the other channel would send, or — most dangerously — a shared provider credential file, which two independently-refreshing proxies would corrupt through OAuth refresh-token rotation. Under each channel's defaults — and under any explicit override the user picks that does not itself collide — the two stacks SHALL be able to run simultaneously. Two dev stacks SHALL be able to run simultaneously too, when each has its own ports, its own `INFLEXA_STACK_NAME`, and its own data home and config home (`XDG_DATA_HOME`, `XDG_CONFIG_HOME`). Two stacks that share the data home are refused (see the requirement `Two stacks do not share a data root`). The one exception is by design: an explicitly persisted `postgres.port` applies to BOTH channels (per the per-field override contract) and so reintroduces contention on that single port — a consequence the customizing user owns.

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

#### Scenario: Production paths and ports are unchanged

- **WHEN** the CLI runs as a compiled binary after this change
- **THEN** every pre-change stack path and published port is byte-identical to its pre-change value, the new SearXNG port excepted, and existing containers, credentials, and data are picked up as-is

#### Scenario: A dev stack never touches the production credential

- **WHEN** the dev launch gate needs a provider credential and only the production credential dir holds one
- **THEN** the dev flow treats itself as not authenticated and drives its own sign-in into the dev credential dir, leaving the production credential file unread and unwritten

### Requirement: Setup prompts for Postgres credentials and port

`inflexa setup` SHALL interactively prompt the user for Postgres username (default `inflexa`), password (default `inflexa`), and port (default: the channel-aware `env.postgresPort`) using `@clack/prompts` with `defaultValue` and `placeholder` so pressing Enter accepts the default. Only explicit choices SHALL be persisted to `config.json` under the `postgres` key. Because `config.json` is shared by both build channels, a port equal to EITHER channel's sibling default — production 8432 or dev 8434, the *reserved* channel defaults — SHALL NOT be persisted, from either channel: freezing one channel's default there would override the other channel's default and re-create the very stack collision environment-aware defaults remove. A genuinely customized value (any non-reserved port, or a non-default host/user/password), by contrast, SHALL be persisted and therefore applies to BOTH channels — deliberate, per the per-field override contract; a user who customizes the port on a dual-build machine owns that cross-channel consequence. The persisted block SHALL be rebuilt from the prompted values (never merged over the previous block). Symmetrically, `resolvePostgresConfig` SHALL ignore a persisted port equal to a reserved channel default and fall back to THIS channel's sibling default, so a pin an earlier build froze self-heals on the first resolve from EITHER channel — not only when a setup re-run happens to land on the channel whose default the pin matches. A port that equals `INFLEXA_POSTGRES_PORT` SHALL NOT be persisted either. The prompted values SHALL be used in the generated compose file for this run regardless of what is persisted.

Every Postgres field SHALL be answerable (flags `--postgres-user`, `--postgres-password`, `--postgres-port`, `--postgres-database`, `--postgres-host`; file `postgres.{user,password,port,database,host}`): an answered field skips its prompt and is treated exactly as a typed value — the persist-only-explicit contract is unchanged, so an answer equal to its default persists nothing and the run still converges. Under batch resolution (`--yes` or non-TTY), unanswered fields SHALL resolve silently to the current resolution without persisting. An answered port equal to a RESERVED channel default SHALL be rejected during batch upfront validation — the interactive warn-and-use-once behavior would silently not persist the value, which automation cannot see; interactively that behavior is unchanged.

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

- **WHEN** `config.json` carries a `postgres.port` equal to a reserved channel default (frozen by an earlier setup) and the user re-runs setup accepting the prompted defaults
- **THEN** the persisted `postgres.port` is removed, and each channel resolves its own default port again

#### Scenario: A frozen default self-heals at resolve time from either channel

- **WHEN** `config.json` carries a `postgres.port` equal to a reserved channel default (e.g. the production 8432 frozen by an older build) and the CLI resolves the Postgres config on ANY channel — including the dev channel, whose default the pin does not equal — without a setup re-run
- **THEN** the reserved pin is ignored and the port resolves to that channel's own sibling default, so a dev developer is never dragged onto the production port and the collision cannot silently persist

#### Scenario: An answered field skips its prompt

- **WHEN** `inflexa setup --postgres-password s3cret` runs on a TTY without `--yes`
- **THEN** the password prompt is skipped (the answer is the value) and the username and port prompts still run

#### Scenario: Batch unanswered fields resolve silently

- **WHEN** `inflexa setup --yes` runs with no Postgres answers
- **THEN** the current resolution is used without prompting and nothing is persisted

#### Scenario: A reserved-port answer fails batch validation

- **WHEN** `inflexa setup --yes --postgres-port 8432` runs
- **THEN** setup fails during upfront validation naming the reserved channel defaults, before any container work

#### Scenario: Prompted values are used in compose file

- **WHEN** the user enters custom credentials during setup
- **THEN** the generated compose file uses those credentials as the `POSTGRES_USER`, `POSTGRES_PASSWORD`, and published port

### Requirement: Connection defaults, all per-field overridable

The CLI SHALL default database `inflexa`, user `inflexa`, password `inflexa`, host-published port `8432`. Every connection field — host, port, database, user, password — SHALL be individually overridable through the `postgres` key in `config.json`. In a dev build, `INFLEXA_POSTGRES_PORT` SHALL replace the port, also when `config.json` sets one. Missing or partial config SHALL fall back per-field to these defaults and SHALL NOT fail boot. The image (`pgvector/pgvector:pg18`) is NOT user-overridable via config.

#### Scenario: Defaults when no config exists

- **WHEN** the config file has no `postgres` key
- **THEN** the resolved connection uses database `inflexa`, user `inflexa`, password `inflexa`, port `8432`

#### Scenario: Partial override keeps unset defaults

- **WHEN** the config file sets only `postgres.port` to `5433`
- **THEN** the resolved connection uses port `5433` and the default database, user, and password

#### Scenario: Explicit full override is honored

- **WHEN** the config file sets `postgres.{host,port,database,user,password}` to custom values
- **THEN** every one of those custom values is used in place of the defaults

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

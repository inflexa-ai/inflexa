## MODIFIED Requirements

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

## ADDED Requirements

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

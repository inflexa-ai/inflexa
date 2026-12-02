# Proposal

## Why

A developer can work in more than one clone of the repository at the same time. Each clone must start its own dev stack and its own local server. A second stack cannot start today, because the ports of the stack are fixed values, and the compose project name and the container names are fixed (`inflexa-dev`). A start of the second stack binds the same ports, or it makes `docker compose` replace the containers of the first stack.

## What Changes

- A dev build reads the host ports from `INFLEXA_SERVER_PORT`, `INFLEXA_CLIPROXY_PORT`, `INFLEXA_POSTGRES_PORT`, and `INFLEXA_SEARXNG_PORT`. Each variable that is not set keeps the current port.
- A dev build reads the name of the stack from `INFLEXA_STACK_NAME`. The name is the compose project name, the prefix of the container names, the network name, and the prefix of the Postgres volume name. The default is `inflexa-dev`.
- A production build ignores the five variables. Its ports and names do not change.
- A value that is not a port number (1 to 65535), or a name that is not a valid compose project name, stops each command with an error that names the variable. A fall back to the default is not permitted, because a default name makes compose replace the containers of the base stack.
- `INFLEXA_POSTGRES_PORT` wins over `postgres.port` of `config.json`. A port that comes from the variable is never written to `config.json`.
- The proxy container keeps its fixed container port, and the compose file publishes the host port of `INFLEXA_CLIPROXY_PORT` over it.
- The compose write, `inflexa down`, and `inflexa setup` refuse a compose file of the data root that names another stack, that has no top-level `name: <stack>` line, or that cannot be read. Two stacks on one data root share the Postgres data and the proxy credentials.
- A server refuses to write the discovery file when that file names a live server of this host on a different port, or when the file cannot be read.
- The test preload sets the five variables to an empty value, thus a `cli/.env` of a clone cannot change a test.
- The issue asks that `stackPorts` reads the variables. A new resolver does it, and `stackPorts` stays the pure defaults, because the reserved Postgres ports derive from the defaults.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `postgres-provisioning`: the stack identity of a dev build can come from the environment, the proxy has a fixed container port, the Postgres port has a new source with a rule of precedence, and two stacks cannot share a data root.
- `searxng-provisioning`: the port in the SearXNG URL can come from the environment in a dev build.
- `local-server`: the port of the server of a dev build can come from the environment, and a second server of one data root does not replace the discovery file of a live server.

## Impact

`cli/src/lib/env.ts`, `cli/src/index.ts`, `cli/src/lib/config.ts`, `cli/src/modules/infra/compose.ts`, `cli/src/modules/infra/setup.ts`, `cli/src/modules/infra/lifecycle.ts`, `cli/src/modules/infra/proxy_config.ts`, `cli/src/modules/infra/credential_state.ts`, `cli/src/server/serve.ts`, `cli/.env.example`, `cli/CLAUDE.md`, `cli/src/test_support/preload.ts`, `cli/src/test_support/stack_child.ts`, and the tests of each. No new dependency. A user of a release build has no change.

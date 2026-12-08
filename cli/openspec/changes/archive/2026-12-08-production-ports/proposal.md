# Proposal

## Why

The production stack publishes the server on 8431, Postgres on 8432, and the proxy on 8317. Development servers commonly use the 8xxx range, so an installed Inflexa takes ports that a developer's own tools want, and the reverse (issue #973, user decision D4 of epic #975).

## What Changes

- The production host ports move to one block, 2843x: server 28431, Postgres 28432, proxy 28433. SearXNG keeps 28437, which is already in the block.
- A fresh installation uses the new ports.
- An existing installation moves at its next start, with its data. Each start already regenerates the compose file and runs `compose up -d`, which recreates a container whose published port changed and keeps the Postgres data (bind mount or named volume).
- The proxy keeps its container port (8317 in production, 8318 in dev). Its `config.yaml`, written one time, holds the container port and stays valid. Only the published host port moves.
- The former production Postgres default 8432 stays a reserved port. A `config.json` that holds 8432 (a pin of an older build) is ignored at resolve time and never persisted, so that installation moves to 28432 and does not stay on 8432.
- A running server of the old version keeps 8431 until it stops. A client reaches it through its discovery file, and the next server binds 28431. `inflexa up` and `inflexa setup` refuse while such a server lives, because their compose up would move the containers under it.
- The OAuth callback ports and the development ports (8434, 8436, 8318, 28438) do not change.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `postgres-provisioning`: the production default ports, the reserved Postgres ports (the former default 8432 is added), and the fixed container port of the proxy (now independent of the production host port).
- `local-server`: the production server port is 28431.

## Impact

- `src/lib/env.ts`: `stackPorts`, `reservedPostgresPorts`, `env.cliproxyContainerPort`.
- The messages and comments that name the reserved ports or the former production ports: `src/server/routes/machine.ts`, `src/tui/app_config.tsx`, `src/lib/config.ts`, `src/modules/infra/setup.ts`, `src/modules/infra/setup_answers.ts`, `src/modules/infra/postgres_types.ts`.
- `src/client/server.ts` and `src/cli/index.ts`: the refusal of `inflexa up` and `inflexa setup` under a server on a different port.
- Tests that pin the production ports.
- A browser bookmark of `http://127.0.0.1:8431/gui/` stops working; `inflexa gui` prints the new link.

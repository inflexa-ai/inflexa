# Design

## Context

`stackPorts` (`src/lib/env.ts`) is the one source of the host ports of each build channel. Each other site reads `env`: the compose file, the proxy URL, the SearXNG URL, the server bind, and the dev-variable check. Three facts shape the move of an existing installation:

- Each start regenerates the compose file from the current configuration and runs `compose up -d` (`ensureProxyReady`, `ensurePostgresReady`, setup). Compose recreates a service whose configuration changed, a published port included. A move with Docker Compose on macOS showed this. `podman compose` runs Docker Compose v2 or podman-compose. podman-compose 1.0.6 and later label each container with a hash of the compose file and recreate the project when the hash changes (`podman_compose.py`, `compose_up`). podman-compose 1.0.3 has no such check and starts the existing containers. The stack already depends on the recreate for each bump of an image pin, thus this change adds no new dependency on the engine. The Postgres data is a bind mount on macOS and Linux and a named volume on Windows; a recreate keeps both.
- The proxy `config.yaml` is written one time (`writeProxyConfig` keeps an existing file) and holds the port that the proxy listens on inside its container (`proxyConfig`, `proxy_config.ts`). `env.cliproxyContainerPort` is today the channel default host port.
- `config.json` is shared by both channels. A port equal to a reserved default (`reservedPostgresPorts`: the production and the dev default) is never persisted and is ignored at resolve time. Older builds froze 8432 into `config.json`.

## Goals / Non-Goals

**Goals:**

- One production block for the four ports, outside the ranges that development tools use.
- A fresh installation and an existing installation end on the same ports, with the data kept and with no step for the person.

**Non-Goals:**

- The dev ports and the OAuth callback ports.
- A rewrite of an existing `config.yaml` or `config.json`.
- A stop or a move of a running server of the old version.

## Decisions

### The port block: 2843x

Production: server 28431, Postgres 28432, proxy 28433, SearXNG 28437.

- The whole range 28400-28499 is unassigned in the IANA service-name and port-number registry (read 2026-12-08).
- Common development tools stay below 10000 (3000, 4200, 5000, 5173, 8000, 8080, 8888) or use other known ports (5432, 6379, 9229, 27017). No common tool uses 2843x.
- 2843x is below each ephemeral range: Linux 32768-60999, macOS and Windows 49152-65535. An outbound socket never takes the port.
- The last two digits keep the old order of the stack (31 server, 32 Postgres), so the numbers stay easy to read. The proxy takes the next free number, 33.
- SearXNG chose 28437 with the same analysis (`docs/web-search-research.md`, section 5). It is already in the block, so it does not move and its container is not recreated.
- The dev SearXNG port 28438 is in the same block. This is no collision: the dev and production values stay different, and the epic is about third-party development tools, not the dev channel of Inflexa.

Alternatives: a block in 10000-19999 (also free, but closer to tools such as 11211 memcached, 15672 RabbitMQ, and 19000 Expo); a block above 32768 (inside the Linux ephemeral range).

### The proxy keeps its container port

`env.cliproxyContainerPort` becomes 8317 in production and 8318 in dev, independent of `stackPorts`. The compose file publishes `127.0.0.1:28433:8317`. The existing `config.yaml` (`port: 8317`) stays valid, and the in-container credential probe keeps 8317.

Alternative: move the container port to 28433 and rewrite the `port:` line of an existing `config.yaml`. That is a second textual edit of a file that the proxy watches, for no gain: the container port is not visible outside the container.

### The former Postgres default stays reserved

`reservedPostgresPorts` holds the production default 28432, the dev default 8434, and the former production default 8432. A `config.json` that holds 8432 resolves to the default of the channel (28432 in production, 8434 in dev), and setup never writes 8432. Without this, a frozen 8432 becomes a valid custom pin after the move, and that installation stays on 8432.

Trade-off: a person cannot choose 8432 as a custom port. Any other port is still a valid choice. The messages that name the reserved ports read the list instead of a literal.

### The start of the stack is the migration

The regeneration at each start of the stack (the server boot, `inflexa up`, `inflexa setup`) is the migration: the compose file gets the new ports, `compose up -d` recreates the proxy and the Postgres containers, and the data stays. No code rewrites a file of the person.

The server needs one guard. A client reads the port from the discovery file, so it reaches a server of the old version on 8431. An instance command replaces that server when it is idle and older (`ensureServer`), and the new server boot moves the stack. But `inflexa up` and `inflexa setup` are machine commands: they never replace a server, and their compose up moves the containers under a live old server, whose pool and proxy URL then name closed ports. Thus, in a production build, `up` and `setup` refuse while a live server holds a port other than the server port of the build, and tell the person to stop it first. The test is the port, not the version. In a production build the server port fixes each stack port, so a different server port shows a different set of stack ports. A dev build skips the check: its variables move the server port and the stack ports apart, so the server port proves nothing there. A compose up under a dev server with other variables is possible today too, and this change does not touch it. The check is a refusal of a wrong order, not a lock, the same as the other server checks (`discoveryConflict`).

Alternative: `up` and `setup` replace an older idle server, as `ensureServer` does. That puts the replace logic into two machine commands, and a busy server still needs the refusal.

## Risks / Trade-offs

- [A busy server of the old version stays on 8431 until its work ends.] → `inflexa up` and `inflexa setup` refuse while it lives, and a new server cannot start while its discovery file names it. The stack moves when that server stops.
- [A browser bookmark of the old GUI address stops working.] → `inflexa gui` prints and opens the new link.
- [A custom `postgres.port` of 28431 or 28433, valid before this change, now collides with the server or the proxy, and the start fails at the bind.] → Such a pin is not likely. The bind error names the port, and the person can change the pin.
- [A dev `cli/.env` that used 28431, 28432, or 28433 now stops each dev command with "a port of the production stack".] → The error names the variable.
- [podman-compose 1.0.3 (for example the Debian 12 package) does not recreate a changed container, thus the containers keep the former ports and the boot of the new server fails at Postgres.] → Run `inflexa server stop`, then `inflexa down`: the next start creates the containers on the new ports, and the data stays in the bind mount. The same version already ignores each bump of an image pin, and the fix of that engine gap is its own change.
- [A Windows host with Hyper-V can exclude port ranges.] → The exclusions come from the dynamic range (49152-65535 by default), which 2843x is below.

## Migration Plan

No step for the person. The next start of the stack by a new binary moves it.

A rollback to an old binary moves the stack back the same way: the old binary regenerates the compose file with the old ports, and the new binary persists no port. The old binary has no guard: an old client never replaces the newer server on 28431, and an old `inflexa up` moves Postgres back to 8432 under it. Stop the server before a rollback.

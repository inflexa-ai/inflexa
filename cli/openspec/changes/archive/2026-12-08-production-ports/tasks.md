# Tasks

## 1. The production ports

- [x] 1.1 Set the production defaults of `stackPorts` (`src/lib/env.ts`) to server 28431, Postgres 28432, proxy 28433, SearXNG 28437. Update each comment that states the former ports or says that the production ports equal their historical values (`env.ts` above `StackPorts`, on `stackPorts`, and on `reservedPostgresPorts`). Verify with the env test of the production ports.
- [x] 1.2 Make `env.cliproxyContainerPort` 8317 in production and 8318 in dev, independent of `stackPorts`. Verify with a compose test that a production build publishes `127.0.0.1:28433:8317` and that a proxy config of the former version (`port: 8317`) stays unchanged.
- [x] 1.3 Add the former production default 8432 to `reservedPostgresPorts`. Make each message that names the reserved ports read the list, with a reason that is also true for a former default: `src/server/routes/machine.ts`, `src/tui/app_config.tsx`, `src/lib/config.ts` (the warning and the comments), `src/modules/infra/setup.ts` (the interactive warning and the comment of `explicitPostgresFields`), `src/modules/infra/setup_answers.ts`, `src/modules/infra/postgres_types.ts`. Verify with tests that a `config.json` port 8432 resolves to 28432 in production and to 8434 in dev, and that setup does not persist 8432.
- [x] 1.4 Make `inflexa up` and `inflexa setup` of a production build refuse, before their first write, while a live server holds a port other than `env.serverPort` (`src/client/server.ts`, `src/cli/index.ts`). Verify with a test that a server on another port stops the command with its pid and port, and that a server on the own port does not.
- [x] 1.5 Update the tests that pin the former production ports, and verify that each new assertion fails on origin/main.

## 2. Integration

- [x] 2.1 Run the tests of the changed files, `bun run typecheck`, and `bun run lint` in `cli/`, and verify that each passes.
- [x] 2.2 On a Mac with no production stack (`docker ps -a` shows no `inflexa-cliproxy`, `inflexa-postgres`, or `inflexa-searxng`), with an isolated data home and config home: start a stack and a server with the former production build (0.28.0), and write a row to Postgres. Verify that `inflexa up` of a production build of this branch refuses while that server lives. Stop the server, then run `inflexa up` and `inflexa server start` with the new build. Verify that the containers publish 28432 and 28433, that the row is there, and that the server binds 28431. This check covers the scenario "The next start moves the containers and keeps the data", which needs a real container engine.

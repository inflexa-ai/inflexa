# Tasks

## 1. The resolver

- [x] 1.1 Add `stackSettings(channel, vars)` to `src/lib/env.ts`. It returns the ports, the stack name, whether the Postgres port came from the environment, and an error text or `null`. `stackPorts` stays the pure defaults. Done when: `src/lib/test/env.test.ts` shows the defaults without variables, the values with variables, the ignore of the variables in a production channel, and one error for each bad port and bad name.
- [x] 1.2 Take `env.cliproxyPort`, `env.cliproxyContainerPort`, `env.postgresPort`, `env.searxngPort`, `env.serverPort`, the URLs of them, `env.stackName`, and `env.postgresPortFromEnv` from the resolver with `process.env`. Done when: typecheck passes and no other file reads the five variables.
- [x] 1.3 Stop each command in `src/index.ts` with the error of the resolver, the same way as for `dataRoot.error`. Done when: a test runs the CLI with a bad `INFLEXA_STACK_NAME` and finds the error with the variable name and a non-zero exit code.
- [x] 1.4 Set the five variables to an empty value in `src/test_support/preload.ts`. Done when: the full suite passes in this clone, whose `cli/.env` sets them, and a CLI child of a test sees the defaults.

## 2. The stack name and the proxy port

- [x] 2.1 Make `PREFIX` of `src/modules/infra/compose.ts` equal to `env.stackName`. Done when: `compose.test.ts` shows the default names in process, and a child process with `INFLEXA_STACK_NAME` set shows the project name, the container names, the network, and the volume name.

- [x] 2.2 Publish the host port of the proxy over `env.cliproxyContainerPort`, and use that port in `proxyConfig` and in `credential_state.ts`. Done when: the compose test shows `127.0.0.1:9418:8318` for a custom host port, and the file without variables names the same containers and publishes the same ports as before this change.

- [x] 2.3 Refuse `writeComposeFile` and `composeDown` when the compose file declares another stack name. Done when: `compose.test.ts` shows the refusal for a file of another name (quoted and unquoted), the refusal for an unreadable file, and the pass for the same name and for a missing file. A setup test shows that a refused setup writes no config and starts no transfer. A test shows the refusal of a file with no recognized `name: <stack>` line.

- [x] 2.4 Refuse the discovery write of a server when the discovery file names a live server of this host, with a different pid, on a port other than its own port. Done when: a test of `runServe` with a live holder on another port shows the exit with its pid and port, and the file stays as it was. A test shows that a live record on the own port is replaced, and that an unreadable discovery file stops the server.

## 3. The Postgres port

- [x] 3.1 Let `resolvePostgresConfig` use `INFLEXA_POSTGRES_PORT` before the port of `config.json`. Done when: a test of the pure port rule shows that the variable wins over a persisted port and over a reserved port.
- [x] 3.2 Let `explicitPostgresFields` drop a port that comes from the variable. Done when: a test shows that setup does not persist it, and that a different port still persists.

## 4. Proof and docs

- [x] 4.1 Start the stack of this clone and a second stack with the default ports at the same time. Done when: `docker compose ls`, `docker ps`, and a health request to each local server show both stacks, and the stop of one leaves the other running. The report holds the output.
- [x] 4.2 Document the five variables in `.env.example` and in the section "The local server" of `cli/CLAUDE.md`, and correct its sentence "One local server for each OS user and each build channel". Done when: the text names the default of each variable, the precondition of a separate data home and config home, and the rule of precedence for the Postgres port.

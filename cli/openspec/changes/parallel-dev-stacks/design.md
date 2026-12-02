# Design

## Context

`stackPorts(channel)` in `src/lib/env.ts` gives the four host ports from the baked build channel. `env` freezes them at import. Each consumer reads `env.*Port`, thus one place decides a port. The name of the stack is `PREFIX` in `src/modules/infra/compose.ts`. It gives the compose project name, the container names, the network name, and the Postgres volume name. `env.ts` is the only reader of `process.env`.

The proxy port is also in two files and one probe: `proxyConfig` writes it into `config.yaml` one time (an existing file is never rewritten), the compose file publishes it, and `credential_state.ts` dials it inside the container.

The paths of a clone already move with `XDG_DATA_HOME` and `XDG_CONFIG_HOME`: the compose file, the mount sources, the discovery file of the server, and the locks are under the data root. Two stacks that share the data home share the compose file, the Postgres data directory, and the proxy credential directory. See `proposal.md` for the motivation.

## Goals / Non-Goals

**Goals:**

- One resolver decides the ports and the name from the channel and the environment.
- Without the variables, a dev build is unchanged byte for byte.

**Non-Goals:**

- The macOS Keychain items. The clones continue to share them.
- A flag, a key of `config.json`, or an entry in `--help` for the variables. They are for a developer, the same as `INFLEXA_SANDBOX_IDLE_MS`.

## Decisions

### D1. A pure resolver beside `stackPorts`

`stackSettings(channel, vars)` returns the ports, the name, whether the Postgres port came from the environment, and an error text or `null`. `stackPorts(channel)` stays the pure channel defaults, because `reservedPostgresPorts` must not move with the environment: a reserved port is a default of a channel, not a choice of a shell. `env` takes its ports and its name from the resolver, with `process.env` as the input. A test gives its own `vars`, because `env` freezes at import.

A production channel ignores `vars`. A release build thus cannot change through a variable.

### D2. A bad value is an error, not a fall back

`sandboxIdlePeriodMs` falls back to its default for a bad value. This resolver does not. A bad `INFLEXA_STACK_NAME` that falls back to `inflexa-dev` gives the name of the base stack, and `docker compose up` then replaces the containers of the base stack, because the container names are equal. A bad port that falls back to the default has the same effect on the ports. The resolver therefore returns the defaults and an error text, and `src/index.ts` calls `fail()` with it before it runs a command, the same as for `dataRoot.error`.

A port is a string of ASCII digits with a value from 1 to 65535. A name matches `^[a-z0-9][a-z0-9_-]*$`, which is the rule of a compose project name and is also valid for a container, a network, and a volume name. An empty value counts as not set.

### D3. The environment wins over `config.json` for the Postgres port

The brief asks the design to decide. The rule is the rule of `INFLEXA_DATA_DIR`: a variable is an explicit choice of the shell that runs the command, and a file holds an older choice. A clone has its own config home, but a value that setup persisted there earlier must not move the stack silently. `resolvePostgresConfig` uses the port of the variable when it is set, and skips the reserved-port check for it. The check protects the shared `config.json`, and the variable is not in that file.

A port that comes from the variable must not reach `config.json`. `explicitPostgresFields` drops a port that equals the port of the variable, as it drops a reserved port. The write route of the settings accepts that port in the same way as it accepts the default of the channel, and the drop makes the write a no-op.

Alternative: the file wins. It is rejected, because a clone then ignores its own variable when the machine file has a port, and two clones can collide again with no message.

### D4. The proxy keeps a fixed container port

The host port and the container port were one value. The resolver now moves the host port only. `proxyConfig` and the in-container probe use the channel default (`env.cliproxyContainerPort`), and the compose file publishes `127.0.0.1:<host>:<container>`. Each stack has its own network, thus the container port never collides. A config file that an earlier run wrote stays valid, and a compose file without variables names the same containers and publishes the same ports as before. Alternative: rewrite `config.yaml` when the port changes. It is rejected, because the file holds the management key and the code never rewrites it.

### D5. One name for all the identity

The name stands alone as the project name and as the network name, and YAML reads an unquoted `true` or `0` as a boolean or a number. The compose file therefore quotes both. A name in a container or volume name has a suffix, thus it is always a string.

`PREFIX` takes `env.stackName`. The container names, the network, the volume, and the compose `name:` derive from it as before. No second variable names a part of it.

### D6. A compose file of another stack is refused

`postgresRootConflict` inspects the running container by its name. A second stack has other names, thus the guard cannot see a second stack on the same data root. The compose file lives in the data root and declares the project name, thus it is the owner mark of the root. `writeComposeFile` and `composeDown` refuse when the declared name differs from `env.stackName`. A file with the old unquoted form is read as well. Alternative: ask the engine for each container that mounts the data directory. It is rejected, because it sees only running containers, does not cover `down`, and needs an engine call. The check runs at the start of `postgresRootConflict`, thus before a login or a write, and at the start of `up` and `down`, before `ensureRuntime` can write the runtime pin. It is a refusal of a wrong setup, not a lock: two first runs at the same instant can both pass. Only a missing file passes. Any other read error refuses, because the owner of the root is then not known. The CLI always wrote the owner as one top-level `name: <stack>` line, since the first compose generator. Thus a file with no such line, or with a different spelling of the key, is not a file of the CLI, and it refuses too. The write stays a write in place, and it sets mode 0600 at each write, because the file holds the Postgres password. Thus a crash in the write can leave an empty file, and the check refuses it with the advice to delete it. The check reads at most 64 KiB, and only from a regular file, thus a large file or a FIFO at the path cannot make a command wait forever. In `setup`, the check is the first step after the answers validate, thus before each config write and each transfer. The accepted cost: a person who renames the stack of one data root is refused, and the message says how to stop the old stack.

### D7. The test preload empties the variables

A clone holds the variables in `cli/.env`, and Bun loads that file for `bun test` and for each CLI child of a test. A deleted variable comes back in a child, but an empty one does not. The preload sets the five variables to an empty value, which the resolver reads as not set.

### D8. How the tests set a value

`env` freezes at import. The resolver takes its `vars` as a parameter and a test calls it in the process. The Postgres port rule is a pure function of the persisted port, the port of the variable, and the channel default, and a test calls it in the process. A test of the compose text with a custom port or name runs a child process with the variables set, because the names are constants of the module.

### D9. A second server of one data root is refused before the discovery write

Two servers of one data root bind different ports when `INFLEXA_SERVER_PORT` differs. Thus the bind does not stop the second server. Its discovery write would replace the file of the live server, and its exit would remove that file. After the bind, the server reads the discovery file. If the file names a live server of this host on a different port, with a different pid, the server stops with the pid and the port of that server. The bind decides for the own port: the bind succeeded, thus a record on the own port is stale, also when its pid now names a different process. A discovery file that exists but cannot be read refuses, the same rule as D6. The check is a refusal of a wrong setup, not a lock: two starts at the same instant can both pass. A record of a live server of another host is replaced, as before this change: the refusal covers this host only.

## Risks / Trade-offs

- [Two clones set the same port by mistake] → The second bind fails and names the port. The resolver does not compare the clones.
- [A clone sets only some of the ports] → The others keep the defaults and can collide with the base stack. The variables are independent by design, and the issue names each one.
- [The error line echoes a value from the environment] → `printable` writes each character outside printable ASCII as `\u{hex}`.
- [The data of a stack remains after the name changes] → The data root decides the data, not the name. The name decides the containers and the volume on Windows.
- [A dev variable names a production value, for example `INFLEXA_STACK_NAME=inflexa`] → Refused. The compose file of the dev build is a different file, thus the owner check cannot see the production stack. A dev stack with the production name takes the production containers, and a production port takes the port of a production client.
- [The sandbox reconciler of a runtime and the OAuth login container are not separated by the name] → Accepted, the same as between the production and dev channels today. The reconciler lists the containers of one engine, and the login container publishes fixed callback ports.
- [`server-start` changes the same requirement of `local-server`] → The delta of this change uses the text of `server-start`. At the archive of the second change, compare the main requirement and restore the variable clause if it is lost.

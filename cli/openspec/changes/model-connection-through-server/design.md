# Design

## Context

- The direct credential is a refreshing source (`lib/credential.ts`). The `auth` block has the kinds `env` and `command` (`modelAuthSchema`, `lib/config.ts`).
- The credential store of the named credentials already exists (`modules/customization/credentials.ts`, `secret_store.ts`). It writes to the macOS Keychain, else to a `0600` file.
- `lib/` must not import a module. `createCredentialSource` is in `lib/`, and the store is in `modules/customization/`.
- The provider login (`runProviderLogin`, `modules/infra/setup.ts`) mixes the login with the terminal: a spinner, the clipboard, the SSH note, and the paste of a callback.
- The MCP sign-in (`POST /api/v1/mcp/:name/auth`) already streams `authorize`, then the outcome, over SSE. Its client pastes a callback through `lib/oauth_callback.ts`.
- The change `server-setup-phase` (issue #971) gives the setup routes under `/api/v1/setup`, the gate step `connection`, and `ConnectionSetup`. A setup route refuses a change in `starting` and `ready`, and a success starts a boot attempt.
- The probes of a direct connection (`probeCredentialSource`, `pingMessagesEndpoint`) are headless. The answered path of setup wraps them in spinners.

## Goals / Non-Goals

**Goals:**

- One login core for the terminal and the server.
- One set of probe and write functions for the answered path of setup and for the route.
- No key in `config.json`, in a log, or in an answer.

**Non-Goals:**

- The setup phase, the setup status route, and the boot after a change (issue #971).
- A change to the TUI. The TUI sign-in keeps `inflexa up` in its terminal, and `inflexa up` runs the login core.
- A sign-out of a provider.
- A `validate: false` on the connection route. A gateway that cannot pass the standard probe keeps `inflexa setup --no-validate`.

## Decisions

### D1. The stored key is a kind of the `auth` block

`modelAuthSchema` gets `{ kind: "stored", scheme }`. The key is in the credential store under the account `models.connection`. A credential name permits only `[a-z0-9_-]`, thus the dot keeps the account apart from each named credential.

Alternative: a static key beside the env key, read at boot. Rejected: the `auth` path already gives the scheme, the cache, the `401` refresh, the model listing, and the probe.

Alternative: a second Keychain service. Rejected: the brief asks to extend the existing store.

### D2. `createCredentialSource` takes the read of the store

`createCredentialSource(config, opts)` gets a required `readStored` function and a required `forHeader` flag. Each caller is a module, and it passes the read of the credential store. `modelKeySourceOpts` gives both for the model connection: a read that gives the key only for its endpoint, and `forHeader: true`, thus a token that a header cannot carry is refused with no text of it. A named credential gives `forHeader: false`, because its value can fill an environment value of an MCP server. A missing argument is a compile error.

Alternative: move `secret_store.ts` into `lib/`. Rejected: it moves a module file and the service names of the store for one read.

A stored key has no expiry, like an `env` token. The source caches it, and a `401` reads the store again.

### D3. One headless login core

The core of `runProviderLogin` becomes a function with no terminal output:

- It provisions the proxy files, runs the login container, and reads the URL from the output.
- It calls `onAuthorize(url, callbackUrl)` one time.
- It stops the container when a given `AbortSignal` aborts.

One step after a login that succeeded records the cliproxy provider, sets the cloak of Claude, and removes a stored key that the change replaces. The terminal flow and the route both call it.

The terminal flow wraps it with the spinner, the clipboard, the SSH note, and the paste. The route wraps it with the SSE frames, one lock, and a restart of a running proxy.

The callback URL is `http://localhost:<port>/`, the redirect of the vendor. The login publishes the port on `127.0.0.1` of the server machine only. A browser on a different computer cannot reach it, thus `POST /setup/connection/sign-in/callback` takes the URL that the browser failed to load. The server delivers it with `deliverCallback` of `lib/oauth_callback.ts`, only to the port of the running login.

### D4. The route composes the headless probes

`PUT /api/v1/setup/connection` calls one new function in `modules/infra/setup.ts`. It does these steps in this order:

1. Make the credential: the key with its scheme (absent: `x-api-key` for the `anthropic` protocol, else `bearer`), or the token of the helper command.
2. Probe it with the probe ladder of `probeCredentialSource`. An ambiguous result fails, the same as an answered source.
3. Ping the model, unless the probe validated the same model.
4. Store the key, with its endpoint in the value of the account. Then write the connection and the model pins in one config write. On the endpoint of the saved connection (`sameDirectEndpoint`: the same provider, the same base URL with no trailing slash, and the same effective protocol), the write changes only the credential source: the saved form of the endpoint and each other field stay, for example `contextWindow` and `requestTimeoutMs`, and the pin of each agent stays: the model pins only an agent with no pin. A saved block that does not parse is not kept, thus the write repairs it. The route trims a trailing slash of the base URL. A new endpoint gets only the new fields, and the model pins each agent, because an old pin names a model of the old endpoint. A sign-in keeps the fields of a saved cliproxy connection, because each cliproxy connection reaches the same local proxy.
5. When the new `auth` is not `stored`, remove the old stored key.

`probeCredentialSource` splits into the resolution of the source and a probe of a resolved credential. Thus a key that is not stored yet gets the same probe.

The answered path of `inflexa setup` keeps its order, its prompts, and `--no-validate`. It calls the same probe, ping, and write functions.

Alternative: send `inflexa setup` through the route. Rejected: setup is a `machine` command that runs with no server.

### D5. The connection routes obey the setup contract

The routes are in the setup group of `server-setup-phase`: `PUT /api/v1/setup/connection` and `POST /api/v1/setup/connection/sign-in`. The wire types are in `src/api/setup.ts`, the contract file. The routes are in their own file (`src/server/routes/setup_connection.ts`), mounted beside the setup routes. The write answers `ConnectionWritten`: the `ConnectionSetup` of the `SetupService`, thus the status route and the write give one read, and `restarting`. Before `ready`, a success starts a boot attempt, the same as `PUT /setup/engine`.

The routes refuse a change while a boot runs, because the boot reads the connection, and while the server stops, because a stop starts no successor. A change reads the state again before its first write, and again before the config write. A stop that starts after the config write leaves the change to the next start of the server, and the answer says `restarting: false`. A restart that another request started after the config write boots a successor on the change, and the answer says `restarting: true`. In `ready` a change that changes the saved `models` block makes the route call `requestRestart("drain")` of the server lifecycle, by user decision C67 of `server-setup-phase` (decided again for this route). The answer says `restarting`, and the client waits on `GET /api/v1/server`. A new stored key for the same connection leaves the block the same: it needs no restart, because a refused request reads the store again. The comparison is with the block before the request. Thus the route remembers a change that the config holds and the `ready` runtime does not use: a restart that did not start, or a sign-in that failed after its record. The next change then restarts the server, also when it changes nothing itself. That design leaves the connection remedy to this change. Thus a refused stored key names a new write, and a sign-in in `ready` repairs a dead login with no terminal.

Alternative: refuse a change in `ready`. Rejected: a GUI user then has no remedy for a refused stored key, because the boot does not resolve a configured source.

Alternative: write the config in `ready` and leave the restart to the client. Rejected: until the restart, a route that reads the saved connection, for example `PUT /api/v1/agents/:role`, checks a model of the new connection and gives it to the runtime of the old one.

### D6. One login at a time, and a stop on disconnect

The callback port of a provider is fixed, thus a second login cannot bind it. One module-level lock covers the sign-in and the direct write, and it gives 409 `conflict` to a second request. A login of a terminal on the same port fails in the container, and the stream gives `failed` with the output. The `signal` of the SSE writer aborts the login when the client goes away.

### D7. The I/O of a helper command

`runCredentialCommand` (`lib/credential.ts`) runs a helper command with `/bin/sh -c`. Each run obeys these rules, and the call that starts the run owns its process, its two pipes, and the reads of the pipes.

1. **The stdout bound.** The read keeps at most 64 KiB of stdout. A larger stdout ends the command, and the call fails with `command_output_too_large` for `stdout`, because no token or ExecCredential is that large.
2. **The stderr bytes kept.** The read keeps the first 64 KiB of stderr as the message of a failure. It reads the bytes after them and drops them, and it does not close the pipe, because a closed stderr can fail a helper that succeeds.
3. **The stderr bytes dropped.** A stderr of more than 1 MiB ends the command, and the call fails with `command_output_too_large` for `stderr`, the same as a larger stdout. The read stops at the first chunk past 1 MiB. Thus a helper with an endless stderr cannot hold the call, and a run makes the caller read at most 1 MiB of stderr and one chunk more.
4. **The limit.** A write of the server gives a limit of 60 s, because a run holds the one connection change. Each other run gives no limit, for example a chat request and the terminal flow, the same as a terminal `apiKeyHelper`, which can wait on a sign-in in a browser. The limit covers the exit of the shell and the two reads. At the limit, the call ends the command and fails with `command_timed_out`. A run with no limit waits until the shell exits and each holder of the stdout or of the stderr closes it.
5. **The end of the command.** At a bound or at the limit, the call ends the command with `SIGKILL`. A run with a limit has its own process group, and the call kills the group. A run with no limit shares the process group of the caller (the server, or the CLI process of the terminal flow), thus the call kills only the shell. The kill runs only before Bun reports the exit of the shell, because after the reap the group id can name a different process. Thus a child of the shell gets the signal only in a run with a limit, and only while the shell is not reaped. After its return, the call sends no signal: a read that ends at its bound after the return ends nothing.
6. **The end of the reads.** At its return, for each outcome, the call cancels each read that is still open. A cancel closes the pipe. Thus no read outlives the call, and the caller reads no output of a child after the return. A child that outlives the shell and holds a pipe fails its next write: on macOS with `EPIPE` and no signal, on Linux with `SIGPIPE`, which ends a child that does not ignore it. A writer that stops at a failed write, for example `yes`, ends. A child that writes nothing more, or that ignores the failure, stays alive, because the call has no safe way to name it (rule 5). Accepted cost: such a child can write again and again at full CPU until it ends. Only a helper that ignores its own failed writes does that, and its output reaches no reader. A process group for each run with no limit would separate the terminal flow from the terminal.
7. **The answer.** The kept stderr goes into the message of a command that exits with a code that is not 0. A read fault of stdout fails the call with `command_spawn_failed` and the cause of the fault. The answer of the route, the log line of a named credential, and the chat error give the exit code and the kind of the failure, and no text of the output, because a helper can print its token, then fail, and a JSON parse error quotes the text. The chat error reaches no person: the harness logs it. Only the terminal flow shows the output, because the person who runs it owns the command.

## Risks / Trade-offs

- [The key is stored, then the config write fails] → The write puts the old stored key back, because the old connection can read it.
- [The login succeeds, then the proxy restart fails] → The stream gives `failed` with the reason. The connection stays recorded, and no boot attempt starts. A new sign-in or `POST /api/v1/server/boot` tries again.
- [A stop of the server while a sign-in runs] → A shutdown hook aborts the login and waits for its end. With an engine that does not answer, that is up to two removals of 30 s each, thus the stop can take 60 s more. A stop after the record waits for the proxy check (30 s) and the proxy restart (60 s) instead, thus 90 s more.
- [A running runtime caches the old key] → A `401` reads the store again. A change of the connection restarts the server.
- [A write for a new endpoint puts its key into the one account before the restart] → The value of the account holds the endpoint with the key, and a reader compares it with the endpoint of its connection after the read. Until the restart, a refused request on the old endpoint then fails with the remedy of the saved credential kind, and the key of the new endpoint never reaches the old one.
- [An error body of an endpoint echoes the key] → The route shows the first 300 characters of the body, as setup does, with each copy of the key or the minted token replaced.
- [An endpoint answers with a large or endless body] → A probe reads at most 64 KiB of an error answer and 8 MiB of a `/models` listing, then cancels the rest. A listing past the bound reads as no listing, and the credential probe still passes. A cut error body loses the characters at its end that can hold a part of the key.
- [The Keychain refuses the write] → The store writes the `0600` file, and it logs a warning with no value.

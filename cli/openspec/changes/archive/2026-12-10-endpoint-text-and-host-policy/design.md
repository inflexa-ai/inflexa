# Design

## Context

`printable` (`lib/env.ts`) makes a local value safe for a terminal: it writes the value as a JSON string and escapes each character outside printable ASCII. Text from a model endpoint has no such step. The message ping cuts an error excerpt and replaces the credential in it. `inflexa setup` prints the excerpt, the listed ids, and the cliproxy ids as they arrive.

The setup routes of the server and the embedding listing send a request to a base URL of the client. `fetchModelEndpoint` (`modules/harness/model_listing.ts`) follows no redirect. `listEmbeddingModels` uses the global `fetch`, which follows one. No route checks the address of the host. The same routes take a helper command, which runs a shell for the holder of the bearer token. Thus the host policy is defense in depth, not a boundary against that holder (decision of 2026-12-09 on #985).

## Goals / Non-Goals

**Goals:**
- One function cleans endpoint text, and each reader calls it one time.
- One check of the host, at the route, before a helper command runs and before a request goes out.

**Non-Goals:**
- The routes that reach the saved connection (`GET /api/v1/models`, `PUT /api/v1/agents/:role`) and the chat requests of the harness. The host of those requests comes from `config.json`, which the checked routes or the person write. The `api-key` base URL of `PATCH /api/v1/settings` is checked at the write, because the boot that the write starts sends the key to it.
- The embedding requests of the harness (the boot probe and each embedding of an `api-key` embedder). The harness owns their `fetch`, thus their redirect. The host check of the settings covers their host.
- `inflexa setup` in a terminal: the person names the host on the own machine.
- The text of the server routes for the GUI: JSON carries each character as data. But the TUI prints the same answers in a terminal, thus the readers below clean the text of an endpoint before a route answers it.

## Decisions

### `visibleText` beside `printable`

`visibleText(text)` removes each control character (`Cc`, where an escape sequence starts), format character (`Cf`, the bidi marks and the zero-width characters), and line or paragraph separator (`Zl`, `Zp`). Each other character stays. Thus a boot error keeps its em dash, and a localized error body stays readable. No other character makes a terminal act: a visible character only shows.

The rule assumes a UTF-8 terminal. An 8-bit terminal reads the UTF-8 byte 0x9B (the second byte of U+00DB) as the C1 control CSI. Each terminal that the cli supports is UTF-8, and the TUI renders UTF-8 (decision of 2026-12-09, R3-K4).

Alternative: escape each character outside printable ASCII, as `printable` does. A server message then shows `\u{2014}` for each em dash (`describeBootError` holds them), and the endpoint text of a boot error must be clean at the client. `printable` keeps its escape and its JSON quotes, because it shows a local value whose edges matter.

The `Cf` class has no string API, thus one regular expression with `\p{Cc}`, `\p{Cf}`, `\p{Zl}`, and `\p{Zp}` carries an `oxlint-disable` directive with that reason.

### The redaction of the excerpt

A credential is a header token where it enters: each character is visible ASCII from `!` to `~` (`isHeaderToken`). Thus only a character outside that alphabet can divide a copy: a removed invisible character, a space, a no-break space, or a letter. A body that wraps a long line divides a copy with a line break and an indentation, which `visibleText` makes spaces. `errorExcerpt` matches the token on the characters of the token alphabet of the clean text only, and replaces each match with the characters between its first and its last character. Then it cuts the end of a body that the bound or a read fault cut: `token.length - 1` characters of the token alphabet and each character after them, so that a prefix of a copy cannot stay. Then it cuts to 300 characters.

A token that is not a header token gives no excerpt: a copy of it can have no match, and an empty token never moves the match forward. No caller gives one (below), thus the guard only keeps the function total.

### The environment key of a direct connection

Each credential source trims its token and refuses one that is not a header token (`headerCredential`, `token_not_header_safe`). The static key of `resolveModelApiKey` had no such check. `fetch` refuses a header value with a line break or a character past U+00FF in an error that quotes the whole value (Bun 1.4.2: `Header 'x-api-key' has invalid value: '<the key>'`). Thus a bad key reached the terminal of `inflexa setup`, the boot error, and the server log.

`resolveModelApiKey` now gives `Result<string | undefined, ModelApiKeyRefusal>`. An empty variable counts as unset, as for `readEnvCredentialVar`. The key loses the white space at its ends. A key that is then not a header token is refused with the name of its variable and no text of the key. A refused `INFLEXA_MODEL_API_KEY` does not fall back to the provider variable, because the person named the override. Each reader reports the refusal with one clause (`modelApiKeyRefusalReason`) and sends no request with the key (decision of 2026-12-10, D9):
- `inflexa setup`: an answered model that the run validates fails the run before its write. Under `--no-validate` the run reads no key, and the boot reports it, as a missing key. The interactive run warns and records the model unvalidated, as with no key.
- The boot: the boot error code `model_api_key_unusable`, with the remedy and the restart of the server. The code joins the closed list of boot error codes, thus `API_VERSION` rises from 5 to 6 (decision of 2026-12-10, D11).
- The listing of `GET /api/v1/models`: the error `key_unusable`, whose reason the picker shows.
- The model check of `PUT /api/v1/agents/:role` and the context window probe read a refused key as no key: inconclusive, and no probe header.

`isHeaderToken` moves from `lib/credential.ts` to `lib/text.ts`, because `lib/env.ts` cannot import `lib/credential.ts`, which imports it.

### The readers

- `pingMessagesEndpoint`: `errorExcerpt` (above). `isModelNotFoundBody` reads the raw body (at most 64 KiB), not the excerpt, because the excerpt is cut and redacted. As a result, a model-not-found body longer than 300 characters now classifies.
- `listedCandidates` (proxy/models.ts, which `listModelCandidates` and the probe listing of setup.ts share), `listConnectionModels` (model_listing.ts, the reader of `GET /api/v1/models` and `POST /api/v1/setup/connection/models`, whose ids the TUI picker prints), and `listEmbeddingModels` (embedding/api_models.ts, the reader of `GET /api/v1/embedding-models`, whose ids the TUI select prints): `isListableModelId` drops each id that is not printable ASCII. An id is a value, not only a label: a request sends it back as it was listed. Thus a listing cannot clean an id: it keeps the id or drops it. The rule is stricter than `visibleText`, which keeps a visible letter outside ASCII. A real catalog names its models in ASCII, thus the strict rule drops no real model, and it needs no list of the characters that a terminal acts on. A person who needs a dropped id types it.
- `discoverySchema` (client/api.ts): a transform on `version` and `host`. `machine` stays raw, because the client compares it and never prints it. `install.path` stays raw, because `describeInstall` already prints it through `printable`, the form of a local path.
- `fetchServerState` and `requestServerBoot` (client/server.ts): `visibleState` cleans `version`, the `provider` and the `model` of a `ready` state, and the boot error of a `failed` state with `visibleBootError` (below). `mode`, `missing`, and `phase` stay as they are: the server code writes each from a closed set, and no text of an endpoint or of the config reaches them. A boot error can quote an endpoint body (`embedding_probe_failed` takes the `ProviderError` message of the harness, which appends the response body) or the host of a lock file. A phase that a newer server adds keeps its fields. `request<T>` casts the answer with no schema, and a schema for the whole state is out of the scope.
- The local paths of the messages in `client/server.ts` (`e.path`, `e.logPath`) use `printable`, as `server/serve.ts` does.

### The boot error at the server

The server cleans a boot error where it makes it, with `visibleBootError` (`lib/env.ts`): the message line by line, because `describeBootError` writes more than one line, and each detail line. `server/boot.ts` makes a boot error at these places: `fromHarnessBootError`, the error of the engine step (`bootEngine`, whose message can hold the output of the start command), the error of the proxy and container gate, and the error of a boot that throws past its Result (`runtime_boot_failed`). Each one gives its error through `visibleBootError`. Thus the 503 body of `requireRuntime`, the state answer, and the log line of `printBootOutcome` hold clean text (decision of 2026-12-10, D10). The client cleans the state again with the same function, because a server of an older version with the same API version can answer.

Alternative: clean the 503 body in the client at `describeClientError`. The server log then stays raw, and each reader of the server must clean the same text.

### `lib/model_endpoint.ts`

The host check and `fetchModelEndpoint` move into one file in `lib/`: the rules of a request to a model endpoint. The embedding module cannot import `modules/harness`, because `harness/runtime.ts` imports `embedding/resolve.ts`.

`checkEndpointHost(baseURL, lookup)` gives `Result<void, HostRefusal>`. It reads the host of the URL. An IP literal is the only address. A loopback name (`localhost`, `*.localhost`, `127.0.0.1`, `[::1]`) passes with no lookup, because RFC 6761 reserves it, and an old macOS hosts file maps `localhost` to `fe80::1%lo0` too (decision of 2026-12-09, D5). `isLoopbackHost` moves from `embedding/api_models.ts` into this file, and the cleartext rule of the embedding listing imports it. A name resolves with `lookup(name, { all: true })` from `node:dns/promises`. Each address goes through one `BlockList` of `node:net` for each class. The first refused address gives the reason, with the host, the address, and the class. The check fails closed: a URL that does not parse or names no host, a lookup that fails, a lookup past its bound, and an answer that is not an IP address are refused with 400 `validation_error`. The refusal is typed: `refused` for an address, `unresolved` for a name. `PATCH /api/v1/settings` lets `unresolved` pass, because the save sends no request, and the boot probe reports a name that does not resolve (decision of 2026-12-09, D6). A name that the check cannot read can answer the second lookup of `fetch` with a refused address. As a result, an endpoint name that does not resolve gives 400 on the listing route, not 200 with a reason.

### The ranges

| Class | IPv4 | IPv6 |
| --- | --- | --- |
| unspecified | `0.0.0.0/8` | `::/128` |
| link-local | `169.254.0.0/16` | `fe80::/10`, also with a zone (`fe80::1%en0`) |
| multicast | `224.0.0.0/4` | `ff00::/8` |
| broadcast | `255.255.255.255/32` | none |
| reserved | `240.0.0.0/4` | none |
| cloud metadata | `100.100.100.200/32` (Alibaba Cloud) | `fd00:ec2::254/128` (AWS), `fd20:ce::254/128` (Google Cloud) |

One ordered table holds each class, its phrase, and its ranges. The check takes the first class that holds an address, thus broadcast comes before reserved, which holds it. `BlockList` matches an IPv4-mapped IPv6 address (`::ffff:a9fe:a9fe`) against an IPv4 rule (measured on Bun 1.4.2). The NAT64 prefix `64:ff9b::/96` also holds an IPv4 address, thus each IPv4 rule adds its NAT64 form (`64:ff9b::<v4>/(96 + prefix)`). The IPv4-compatible form (`::a9fe:a9fe`) and the local-use NAT64 prefix (`64:ff9b:1::/48`) are not covered: macOS routes no IPv4-compatible address, and a local-use prefix is a choice of the network operator.

A lookup gives a link-local IPv6 address with its zone, which `BlockList` does not match, thus the check removes the zone first. As a result, an mDNS `.local` name of a machine on the local network is refused: it resolves to a link-local address too, and `fetch` can connect through it (decision of 2026-12-09, D3). The reason of a link-local IPv6 address tells the person to write the IPv4 address of the machine in the base URL. The IPv4 link-local row (the metadata address of most clouds) names no remedy. The text names no terminal command, because a GUI shows it.

The class `cloud metadata` holds the metadata addresses of the major clouds that are in ranges that the policy permits (shared address space and `fc00::/7`), thus they are a class of their own (decisions of 2026-12-09, D4, and of 2026-12-10, D8). The metadata address of a smaller provider, for example Equinix `147.75.207.207`, is not in the class.

Not refused, with the reason:
- `100.64.0.0/10` except the metadata address: the shared address space, which Tailscale uses for a gateway.
- `198.18.0.0/15`: the fake-IP range of a local proxy, for example Clash.
- The documentation ranges: no packet reaches one, thus a refusal gives nothing.
- `fc00::/7` except the metadata address, and `fec0::/10`: private and site-local, the IPv6 forms of a private network.

### The routes

Each route calls the check after its body parse, its state refusal, and its lock, and before its helper command and its first request. The lock covers the lookup, thus a second change or listing still gets 409. Each route reads the state again after the lookup: a command that starts in a stop outlives the server, and the write runs its helper command before its own refusal. A refusal frees the lock and gives 400 `validation_error` with the reason, also on the field of the base URL, as the body check does. `PATCH /api/v1/settings` checks an `api-key` base URL before its busy check and its write, because a setup step can start during the lookup.

The lookup has a bound of 5 s (`withinDeadline` of `lib/timer.ts`, which clears its timer). A lookup past the bound is refused. A `try`/`finally` frees the lock, also when the check throws. The route options (`SetupConnectionRouteOpts`, `MachineRouteOpts`) take `checkHost: (baseURL) => Promise<Result<void, HostRefusal>>`, so that a test gives a lookup that resolves a name to a refused address.

### No redirect on the embedding listing

`listEmbeddingModels` uses `fetchModelEndpoint`. A 3xx is then not `ok`, and the listing fails with `http_error` and the status, as the other listings do.

## Risks / Trade-offs

- [DNS rebinding] The `fetch` of Bun resolves the name again (its DNS cache does not hold a `node:dns` lookup: `getCacheStats` shows one miss for each `fetch` after a lookup). A name can answer a public address to the check and a refused address to the `fetch`. → A connection to the checked address with `Host` and `tls.serverName` works on Bun 1.4.2. But it loses the `NO_PROXY` match of a company gateway, and the fallback to a second address. The policy is defense in depth, thus the check stays a check of the name before the request. This trade-off is accepted.
- [A model id that is not ASCII] The listing drops it. → No real catalog has one, and the person can type it.
- [The check and the connection resolve apart] The requirement covers the resolution of the check, not the address of the connection. See DNS rebinding above.
- [Wire] The routes of the host check (`PUT /api/v1/setup/connection`, `POST /api/v1/setup/connection/models`, `GET /api/v1/embedding-models`, `PATCH /api/v1/settings`) can answer 400 `validation_error` for a host. A client of `GET /api/v1/embedding-models` already reads 400 for a missing key, and the setup routes already give 400 for a bad base URL. A boot error can have the new code `model_api_key_unusable`. The list of codes is closed, thus `API_VERSION` rises to 6: a client of 5 and a server of 6 refuse each other, and a GUI must give its own text for the new code (D11).

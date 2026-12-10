# Design

## Context

See proposal.md for the reason. `PATCH /api/v1/settings` (`src/server/routes/machine.ts`) refuses a change of `runtime` or `postgres` only when `setup.busy()` is true. The route gets only `start` of the boot, thus it cannot read the phase. The route awaits a host lookup for an `api-key` base URL before the busy test, because a setup step can start during the lookup.

Each route with a JSON body calls `readBody` (`src/server/http.ts`). `readBody` calls `c.req.text()`, which reads the full body before the parse. `Bun.serve` gets no `maxRequestBodySize`, thus the default of 128 MiB applies.

## Goals / Non-Goals

**Goals:**
- The settings route refuses a stack change in two cases: a setup step that runs, or the phase `starting`.
- `readBody` stops the read of a body at its limit.

**Non-Goals:**
- The routes that read a body with no `readBody`, for example an upload route. Response limits.
- A limit for the server as a whole.

## Decisions

### The phase test sits next to the busy test

The route reads `boot.state().phase` after the host lookup, in the same condition as `setup.busy()`. A boot can start during the lookup, as a setup step can. `machineRoutes` takes `Pick<ServerBoot, "start" | "state">`. The message names the boot and tells the person to try again when the boot ends.

The test covers `postgres` too. The boot reads the Postgres settings for the stack and for the pool of the runtime. The Postgres route of the setup already refuses in `starting` (`inUse` in `routes/setup.ts`). The phases `failed` and `ready` keep the save: a failed boot needs a fix, and a change after `ready` applies at the restart.

### readBody counts the bytes

`readBody` takes `maxBytes` in its options, with the default `MAX_BODY_BYTES` (1 MiB). It refuses at once when `Content-Length` is above the limit, and it cancels the body. Otherwise it reads the body with `readPrefix` (`src/lib/bytes.ts`), the bounded reader of the outputs of a command and of an endpoint. `readPrefix` cancels the stream past the bound, thus `readBody` holds at most the limit and one chunk. The text is the same as the text of `Request.text()`.

Alternatives:
- `maxRequestBodySize` of `Bun.serve`. It is one limit for each route, thus a file route cannot take more. Bun also answers with its own body, not the error body of the API.
- The `bodyLimit` middleware of Hono. A middleware on `/api/*` runs before the middleware of a route, thus a route cannot raise the limit. A middleware on each route with a body duplicates the list of the routes that call `readBody`.

`readBody` is the one path of each JSON body, thus the limit sits there.

### The limit values

1 MiB holds each JSON body that carries no file and no list of input paths. A chat message of 1 MiB is about 250 000 tokens, which is more than the context of most models.

A customization route that writes the content of a file states `FILE_BODY_MAX_BYTES`: six times the largest file limit of the store, and `MAX_BODY_BYTES` for the other fields. JSON writes one byte of a string as at most six bytes (`\u0000`). Thus a file at the limit of the store always reaches the store, and the store gives its own size error. The routes are the agent file, the patch of an agent with `prompt`, the skill file, and the template file. An edit with a new `prompt` obeys the limit of the agent file, the same as a write of the file. An edit of the frontmatter alone keeps a larger file that an import or a person wrote.

A route that takes a list of input paths states `INPUT_PATHS_BODY_MAX_BYTES` (16 MiB): the creation of an analysis, the add, the replacement, and the removal of inputs, and the link probe. The input set of an analysis has no count limit, and a client sends the whole set. 16 MiB holds about 100 000 paths of 150 bytes.

### The error code

`body_too_large` with the status 413 (RFC 9110, "Content Too Large"). The message names the limit in bytes.

## Risks / Trade-offs

- [A chat message or a paste above 1 MiB gets 413] → The client shows the message of the error. The model cannot take such a message in most cases.
- [A client of an older build gets the code `body_too_large`] → Its schema of the error body refuses the unknown code. The API version gate of the client stops a client of a different API version first, thus only a client outside this repository, for example the GUI bundle, can see it.
- [The cancel of the stream leaves bytes of the request on the socket] → Bun closes or drains the connection. The response goes out first.

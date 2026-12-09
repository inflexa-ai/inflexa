# Proposal

## Why

Text from a model endpoint reaches the terminal of `inflexa setup` with no escape, thus a hostile endpoint can send escape sequences and bidi marks that a terminal acts on, and a key that a control character divides passes the redaction (inflexa#985). The server routes that send a request to a host that the client names also contact any address, the cloud metadata address included, and the embedding listing follows a redirect (review of inflexa#998: T1, T9, S5-1, S6-1, S7-2).

## What Changes

- One function, `visibleText` beside `printable`, removes each character that a terminal acts on or does not show. It cleans the error excerpt of the message ping where its reader takes it, and the redaction of the key matches each copy across each character outside visible ASCII. The readers of a `/models` listing of `inflexa setup` and of the cliproxy drop each id that is not printable ASCII, because an id goes back to the endpoint. No print site cleans the text again.
- The client cleans the values of the discovery file and of the server state, the boot error included, where it reads them. The local paths in the messages of `client/server.ts` go through `printable`.
- The server cleans a boot error where it makes the error. Thus the 503 body of a route that needs the runtime, the state answer, and the server log hold clean text.
- The routes that reach a host of the client (`PUT /api/v1/setup/connection`, `POST /api/v1/setup/connection/models`, `GET /api/v1/embedding-models`, and the `api-key` base URL of `PATCH /api/v1/settings`) refuse a host that is, or resolves to, a link-local, unspecified, multicast, broadcast, reserved, or cloud metadata address, with 400 `validation_error` before a helper command runs or a request goes out. Loopback and private ranges stay permitted.
- The environment key of a direct connection obeys the rule of each credential source: `resolveModelApiKey` trims it and refuses a key that a request header cannot carry, with no text of the key. Setup, the boot, and the model listing report the refusal.
- The embedding listing follows no redirect. `fetchModelEndpoint` moves to `lib/model_endpoint.ts` with the host policy, because the embedding module cannot import the harness module.

## Capabilities

### New Capabilities

### Modified Capabilities
- `model-connection`: the host policy of the routes that reach a host of the client, the rule that text of a model endpoint is clean after its reader, and the header rule of the environment key.
- `local-server`: a client cleans the values of the discovery file and of the server state, and the server cleans a boot error where it makes it.

## Impact

- `cli/src/lib/env.ts` (`visibleText` beside `printable`), new `cli/src/lib/model_endpoint.ts` (`fetchModelEndpoint`, `checkEndpointHost`).
- `cli/src/modules/infra/setup.ts`, `cli/src/modules/proxy/models.ts`, `cli/src/modules/harness/model_listing.ts`, `cli/src/modules/harness/runtime.ts`, `cli/src/modules/embedding/api_models.ts`.
- `cli/src/lib/text.ts` holds `isHeaderToken`, which `lib/credential.ts` held.
- `cli/src/server/routes/setup_connection.ts`, `cli/src/server/routes/machine.ts`: a route option for the host check.
- `cli/src/client/api.ts`, `cli/src/client/server.ts`, `cli/src/server/boot.ts`, `cli/src/api/server.ts` (the code list and `API_VERSION`).
- Wire: the routes of the host check can answer 400 `validation_error` for a refused host, and a boot error can have the new code `model_api_key_unusable` of the closed list, thus `API_VERSION` rises to 6. No new field.
- No dependency: the address ranges use `node:net` `BlockList`, and the lookup uses `node:dns`.

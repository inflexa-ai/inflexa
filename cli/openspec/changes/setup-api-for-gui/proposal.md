# Proposal

## Why

A trial of a fresh install of Inflexa Pro showed gaps in the data that the server gives the GUI setup (issue #992):

- The model of a direct connection is a free text field.
- The sign-in buttons are hard-coded in the GUI.
- The embedding step does not name the built-in model.
- The image step shows no progress until the first byte moves.

## What Changes

- New route `POST /api/v1/setup/connection/models`. The body is the body of `PUT /api/v1/setup/connection` without `model`. The server lists the models of that endpoint with that credential, and writes nothing. The field rules, the endpoint cleaning, and the request of the listing are the ones that already exist. The answer has the shape of `GET /api/v1/models`.
- `GET /api/v1/setup` gives `signInProviders`: each account kind of the CLIProxyAPI sign-in, with its id, its display name, and its account, Claude first. The account kinds come from one table, and a new login is one entry in it.
- `GET /api/v1/setup` gives `connection.signIn` and `connection.email`, and `images.downloadBytes`: the download size of the sandbox image and of the package store.
- `GET` and `PATCH /api/v1/settings` give the display name, the publisher, and the size on disk of the built-in embedding model.
- The image pull of the boot and of the Postgres setup job reports progress at its start, with `doneBytes` 0 and `totalBytes` `null`. The sizes of the registry manifests resolve while the pull runs. The total appears when each size is known.
- A failed Postgres job gives a reason code, with the port for `port_in_use`. A done step `images` gives the size of the pulled images.
- A failed model listing names its request. The listing of `GET /api/v1/models` has bounds.
- No request with the credential of a direct connection follows a redirect.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `model-connection`: a client lists the models of a direct connection that is not saved, a failed listing names its request, and no request of a direct connection follows a redirect.
- `server-setup`: the setup status gives the sign-in providers and the account of a sign-in, and a failed Postgres job gives a reason code.
- `local-server`: the boot pull reports progress from its start, the route group of the model connection holds the models route, and the sandbox readiness gives the download sizes.
- `local-embeddings`: the settings give the name of the built-in model.
- `agent-model-selection`: the listing of `GET /api/v1/models` has a bound for each page, a bound of models, and follows no redirect.

## Impact

- `src/api/setup.ts`, `src/api/machine.ts`: new wire fields and one body type. No field goes away.
- `src/server/routes/setup_connection.ts`, `src/server/routes/setup.ts`, `src/server/routes/machine.ts`.
- `src/modules/infra/setup.ts`: the credential of a direct body resolves in one function for the write and for the listing. The login tables become one table in `src/modules/infra/oauth_accounts.ts`.
- `src/modules/infra/compose.ts`: the start report of the pull.
- `src/lib/container.ts`: the deadline of a manifest read. It also bounds the size read of the sandbox image transfers.
- `src/modules/embedding/model_pin.ts`: the model name and the publisher.
- `src/server/setup.ts`: the account of a sign-in, and the size of a done step `images`.
- `src/server/sandbox_gate.ts`, `src/modules/libs/store_download.ts`: the download sizes.
- `src/modules/infra/proxy_config.ts`: the Claude credential type comes from the table.
- `src/modules/harness/model_listing.ts`: `fetchModelEndpoint`, which each request of a direct connection uses.
- No new dependency. No config key and no environment variable.

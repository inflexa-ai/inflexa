# Proposal

## Why

A GUI user cannot set up the AI connection today (issue #972, epic #975). The provider sign-in reads its URL from the stdout of a container, and it takes a pasted callback from stdin (`runProviderLogin`). A direct connection reads its static key only from the environment, and the macOS app does not get that environment. The server must give a client each way to connect the model, with no terminal.

## What Changes

- A direct connection can keep its key in the credential store (the macOS Keychain, else the `0600` file): `models.connection.auth` takes `{ kind: "stored", scheme }`. The config holds the kind and the scheme only. The key is never in `config.json` or a log.
- `PUT /api/v1/setup/connection` writes a direct connection after a probe: the endpoint, the protocol, the model, and a credential (a key to store, or a helper command). The route probes the credential and the model first, and writes nothing when a probe fails. A key goes into the store only after the probes pass. The answer is `ConnectionWritten`: the `ConnectionSetup` of `GET /api/v1/setup` (change `server-setup-phase`), and `restarting`. A success starts a boot attempt, or, in `ready`, a restart of the server when the saved `models` block changed.
- `POST /api/v1/setup/connection/sign-in` signs in to a provider (Claude or OpenAI through CLIProxyAPI). The SSE answer gives the authorization URL and the callback URL first, then the outcome. A login that completes restarts a running proxy. One login runs at a time. A success starts a boot attempt, or, in `ready`, a restart of the server when the saved `models` block changed.
- `POST /api/v1/setup/connection/sign-in/callback` delivers a pasted callback URL on the machine of the server, for a browser on a different computer.
- The provider login and the direct write each have one headless implementation. `inflexa setup`, `inflexa up`, and the routes call it. `inflexa setup --yes` with a helper command keeps its flags and its behavior.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `model-connection`: the direct key can come from the credential store, not only the environment. The `auth` block takes the `stored` kind. A client writes a direct connection through a route that probes first.
- `cliproxy-credential-health`: a login that the route drives also restarts a running proxy.
- `local-server`: the model-connection routes.

## Impact

- `src/lib/config.ts`, `src/lib/credential.ts`: the `stored` kind.
- `src/modules/customization/credentials.ts`: the account of the model key in the credential store.
- `src/modules/infra/setup.ts`: the headless login core and the headless direct write, under the terminal flow of setup.
- `src/modules/harness/runtime.ts`, `src/modules/harness/model_listing.ts`: the read of a stored key.
- `src/api/setup.ts` gets the connection wire types. The new `src/server/routes/setup_connection.ts` mounts beside the setup routes of the change `server-setup-phase`. The write answers `ConnectionWritten`, which holds that `ConnectionSetup`. This change stacks on that change.
- The routes are new, and `API_VERSION` 4 of that change covers them. No new dependency.

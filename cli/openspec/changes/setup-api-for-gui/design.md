# Design

## Context

- `listConnectionModels` (`src/modules/harness/model_listing.ts`) lists the models of the saved connection. It takes the connection and the credential through its options, and `requestFor` shapes the request for each mode and protocol.
- `PUT /api/v1/setup/connection` checks its body with `directConnectionBody` (`src/server/routes/setup_connection.ts`). `writeProbedDirectConnection` (`src/modules/infra/setup.ts`) turns the credential of the body into a config `auth` and a wire credential, and runs a helper command one time.
- The login data of each account kind is in four records and one list: `PROVIDER_LOGIN_FLAG`, `PROVIDER_LABEL`, `PROVIDER_CALLBACK_PORT`, `PROVIDER_SLUG` in `setup.ts`, and `OAUTH_ACCOUNT_KINDS` in `setup_answers.ts`. `setup_answers.ts` cannot import `setup.ts`, because `setup.ts` imports it.
- `pullMissingImages` (`src/modules/infra/compose.ts`) waits for each `manifest inspect` before the pull starts, and reports only when `doneBytes > 0`.

## Goals / Non-Goals

**Goals:**

- The models route uses the field rules of the `PUT` and the request of the listing with no copy.
- The data of a login is one entry in one table. A new login also adds its id to the wire union `ConnectionSignInBody["provider"]`, and the compiler names that place.

**Non-Goals:**

- The progress of the sandbox image transfers (`src/modules/libs/transfers.ts`). The issue names the pull of the boot and of the setup. The deadline of the manifest read also applies to the size read of a transfer, because the two share `resolveImageTotalBytes`.
- A change of the wire union `ConnectionSignInBody["provider"]`.

## Decisions

### The models route lists through `listConnectionModels`

A new function in `model_listing.ts` lists the models of a direct endpoint and a credential that the caller resolved. It calls `listConnectionModels` with options that give this connection and this credential, and the fetch of the request signal. Thus the headers, the Anthropic pages, the parse, and the order are the ones of `GET /api/v1/models`.

The alternative was an export of `requestFor` and of the page loop. It gives a second caller of internal parts, and the listing then has two entry points that can drift.

### One function resolves the credential of a direct body

A function in `setup.ts` turns the credential of a body into `{ auth, credential }`. A key gives `{ kind: "stored", scheme }` and the key. A command runs one time, with the limit of the write. `writeProbedDirectConnection` and the models function both call it. A command that fails gives the same message in the two routes.

### The body of the models route is the `PUT` schema without `model`

The route uses `directConnectionBody.omit({ model: true })`. Thus the base URL cleaning (`endpointRoot`), the header check of the key, and the field messages are the same. The wire type is `ConnectionModelsBody = Omit<DirectConnectionBody, "model">`.

### The answer is `ModelList`

The route gives the `ModelList` of `GET /api/v1/models`. A listing that fails is `{ models: null, reason }` with 200, the same as that route. A helper command that fails is 400 `validation_error`, the same as the `PUT`, because it is an error of the body.

The route takes no connection lock, and a boot does not refuse it. It writes nothing, and a boot does not read what it does. But it runs a helper command of the client and reaches a host of the client. Thus the route has its own gate: one listing at a time, and a 409 for a second. A stop refuses a listing, because a command that starts in a stop outlives the server. The read of one page stops at 8 MiB, the bound of the probe of the write.

### One table of the OAuth accounts

A new leaf file `src/modules/infra/oauth_accounts.ts` holds `OAUTH_ACCOUNTS`: for each account kind, its `label`, its `loginFlag`, its `callbackPort`, and its `slug`. `OAUTH_ACCOUNT_KINDS` and `OAuthAccountKind` come from the keys of the table. `setup_answers.ts`, `setup.ts`, and the routes import it. The four records and the list go away.

The file is new because two modules import it and the import cannot go through `setup.ts`. The alternative was the table in `setup_answers.ts`. That file holds the answers contract, and the login flag of the proxy image is not part of it.

The wire union `ConnectionSignInBody["provider"]` stays a closed union in `src/api/setup.ts`, because a client must not import a module. The `satisfies` of the zod schema makes the compiler flag a new kind there.

### The sign-in providers are a field of the setup status

`SetupStatus.signInProviders` lists `{ id, label }` in the order of the table. The list is static data, not a state of the connection. Thus it is not in `ConnectionSetup`, which the `PUT` answer also gives.

### The model name comes from the pin

`MODEL_NAME = "bge-small-en-v1.5"` goes into `model_pin.ts`, beside the URL and the file name of the pin. A bump of the pin changes the name in the same file.

### The pull reports at its start, and the sizes resolve in parallel

`pullMissingImages` reports `{ doneBytes: 0, totalBytes: null }` before it resolves the engine socket. It starts the size reads and the pulls at the same time. When each size is known, it reports again with the total. Each later report carries the total. The `doneBytes > 0` gate goes away.

The size reads never hold the step. The pull does not wait for them at its end, and a size that comes after the end of the pull gives no report. Each `manifest inspect` gets the deadline of an engine query (`ENGINE_QUERY_TIMEOUT_MS`), thus a read that outlives the pull ends on its own. A size that does not resolve keeps `totalBytes` at `null`.

When the engine pull falls back to `compose pull`, no report follows. The progress keeps the last figure of the engine pull.

The alternative was a start report, then the size reads, then the pull. It keeps the pull waiting for the `manifest inspect` of each image, which is the delay that the person saw.

## Risks / Trade-offs

- [Each call of the models route runs a helper command and reaches an endpoint] → The bearer token of the server guards the route. The `PUT` does the same work. One listing runs at a time, the command has the limit of the write, and a page has the bound of 8 MiB.
- [The route fetches a host that the client names, and follows redirects] → The `PUT` probe has the same class. A host policy (manual redirects, no address that is not routed) must cover each route together, in #985.
- [A size report and a byte report can arrive in either order] → Each report reads the current total and the current sum. Thus the last report is correct.
- [`compose pull` without an engine socket gives `doneBytes` 0 until its end] → The spec says so. The GUI shows a pull with no bytes.
- [A fetch error of the listing goes into `reason`] → The key and a minted token pass the header check before the first request, and the URL holds no credential. A test makes sure that no `reason` holds the key.

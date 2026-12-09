# Tasks

## 1. The models of a direct connection

- [x] 1.1 Add the function in `setup.ts` that turns the credential of a direct body into `{ auth, credential }`, and move `writeProbedDirectConnection` onto it. Done when the tests of the `PUT` pass with no change.
- [x] 1.2 Add the listing of a direct endpoint and a resolved credential in `model_listing.ts`, through `listConnectionModels`, and the models function in `setup.ts`. Done when a test against a local Anthropic endpoint and a local OpenAI-compatible endpoint gives the models, the headers, and the pages.
- [x] 1.3 Add `ConnectionModelsBody`, and the route `POST /api/v1/setup/connection/models` with the `PUT` schema without `model`. Done when route tests give 200 `models`, 200 `models: null` with a reason, 400 for a bad field by name, 400 for a failed command, no key in a `reason`, and no write.

## 2. The sign-in providers

- [x] 2.1 Add `src/modules/infra/oauth_accounts.ts` with the one table, derive `OAUTH_ACCOUNT_KINDS` from it, and remove the four records of `setup.ts`. Done when the typecheck passes and the tests of `setup_answers` and of the sign-in pass.
- [x] 2.2 Give `signInProviders` in `GET /api/v1/setup`. Done when a route test gives the ids and the labels in the order of the table.

## 3. The name of the built-in embedding model

- [x] 3.1 Add `MODEL_NAME` to `model_pin.ts` and `embeddingDefaults.builtinModelName` to the settings. Done when a route test of `GET /api/v1/settings` gives `bge-small-en-v1.5`.

## 4. The pull progress from its start

- [x] 4.1 Report `{ doneBytes: 0, totalBytes: null }` at the start of `pullMissingImages`, resolve the sizes while the pull runs, remove the `doneBytes > 0` gate, and give each `manifest inspect` the engine query deadline. Done when a test gives the start report before the first byte and the total after the sizes resolve.

## 5. Proof

- [x] 5.1 Run the changed test files, `bun run typecheck`, and `bun run lint`. Record the models answer of an Anthropic endpoint and of an OpenAI-compatible endpoint in the lane report.

## 6. The approved design of the first start

- [x] 6.1 Give `account` and the design labels in the table, and `account` in `signInProviders`. Done when the setup status test gives them.
- [x] 6.2 Give `connection.email` from the credential file of the proxy. Done when a test of the setup service gives the email of a Claude credential, and `null` for a direct connection.
- [x] 6.3 Give `builtinModelPublisher` and `builtinModelBytes`. Done when a settings test gives `BAAI`, the size of an installed file, and `null` with no file.
- [x] 6.4 Give `request` in a failed listing. Done when tests give the status, the method, and the path for a refused key and a dead endpoint, and `null` before the request.
- [x] 6.5 Give `downloadBytes` in the sandbox readiness, read in the background. Done when a test gives `null` at the first read with no wait, and the sizes at a later read.
- [x] 6.6 Give `reason` in a failed Postgres job. Done when a test gives `port_in_use` for a port that the engine refuses, and `null` for a different failure.

## 7. The contract answers after the fourth review

- [x] 7.1 Give `connection.signIn`. Done when a test of the setup service gives `claude` and `openai` for a cliproxy connection, and `null` for a direct connection, and a test through a real credential file gives the email.
- [x] 7.2 Put Claude first in `OAUTH_ACCOUNTS`. Done when the setup status test gives Claude first.
- [x] 7.3 Give the Postgres port in `port_in_use`, only for the step `containers`. Done when tests give the port for the Docker and the Podman text, and `null` for a different port and a different step.
- [x] 7.4 Give `bytes` in a done step `images`. Done when a test gives the size of a pull with a known total, and no size with no total.
- [x] 7.5 Read the download sizes only in the status routes, and only for a part that a download must still get. Done when tests give no read for a present image, a custom image, and a complete store. The type `SandboxReadinessOpts` of a profile gate has no size reader.
- [x] 7.6 Follow no redirect in the `PUT` probes, the listing of `GET /api/v1/models`, and the listing of `inflexa setup`. Done when a route test of a redirect on the `PUT` sends no key to the other host and writes nothing.
- [x] 7.7 Give no throw for a saved `baseURL` that is not a URL, and give `unreachable` for a body that breaks with no timeout. Done when each test failed before the fix.

## 8. The fifth review

- [x] 8.1 Send each request with the credential of a direct connection through `fetchModelEndpoint`. Done when tests of `GET /api/v1/models` and of the model check through the saved connection fail with a fetch that follows a redirect.
- [x] 8.2 Parse only the first 10,000 entries of a page, and end the listing at a `last_id` that is long or that a URL cannot encode. Done when each test failed before the fix.
- [x] 8.3 Name only `/models` in the request of a base URL that is not an http URL. Done when the test of a base URL with a password failed before the fix.
- [x] 8.4 Match only the published Postgres port, also in the pasta text of Podman. Done when tests give the port for the pasta text, and `null` for the Postgres port as the port of a different container.

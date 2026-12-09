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

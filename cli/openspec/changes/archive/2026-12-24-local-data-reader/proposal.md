# Proposal

## Why

A person cannot see the cells of an H5AD file, a file of R, or a slide in the local app. A browser cannot read these formats, and the data reader (`images/data-reader`) can. The local server must start the reader and give it one file at a time.

## What Changes

- The local server starts the container of the data reader when a client first asks for a grant, and removes it when the server stops. Nothing starts before that.
- `POST /api/v1/reader/grants` gives a grant for one file, with the rules of `GET /api/v1/fs/read`.
- `POST /api/v1/reader/read` passes a read of the page to the container.
- When the reader cannot run, the answer names the reason, thus the app can tell the person what is missing.
- `inflexa down` also removes a reader that a killed server left.
- A release build has no image of the reader yet, and answers that. A dev build names a local image in `INFLEXA_DATA_READER_IMAGE`.

## Capabilities

### New Capabilities

- `data-reader`: the start and the end of the reader container, the grant for a file, the storage that the reader reads from, and the read of the page.

### Modified Capabilities

- `postgres-provisioning`: `inflexa down` removes the reader container too.

## Impact

- New: `cli/src/api/reader.ts`, `cli/src/modules/infra/reader_container.ts`, `cli/src/server/data_reader.ts`, `cli/src/server/routes/reader.ts`.
- Changed: `cli/src/server/{app,serve}.ts`, `cli/src/server/routes/{fs,files}.ts`, `cli/src/modules/infra/lifecycle.ts`, `cli/src/lib/env.ts`, `cli/src/api/common.ts` (the codes `reader_unavailable` and `reader_starting`).
- `API_VERSION` stays, because the routes are new and no shape changes.
- The reader must have the storage rule and the setting `HOST` of `images/data-reader`.
- No new dependency.

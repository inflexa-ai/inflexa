# Proposal

## Why

An HTML report can hold its pictures and its styles as files beside the page. A viewer that shows these files reads each one by its path. It must get only files of the folder of the report, and only the server can tell where a link leads.

## What Changes

- `GET /api/v1/fs/read` takes `within=<absolute folder>`. A file whose real path is outside that folder gets 403 `forbidden`.
- Without `within`, nothing changes.

## Capabilities

### Modified Capabilities

- `local-server`: the read of a file.

## Impact

- `cli/src/server/routes/fs.ts` and `cli/src/server/routes/files.ts`.
- `API_VERSION` stays, because the value is optional and no response shape changes.

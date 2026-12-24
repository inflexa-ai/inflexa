# Proposal

## Why

The file view of an analysis shows the files of the project. An agent can write links into the workspace and into the download folder. The view must tell a link that leads outside the project from a file of the project. The file picker must still open each place on the machine.

## What Changes

- `GET /api/v1/fs/preview` and `GET /api/v1/fs/read` with an `analysisId` refuse a link of the workspace or of the download folder that leads outside the project: 403 `forbidden` with `details.code` `outside_project`.
- A link that the person made in a different folder of the project still opens.
- Without an `analysisId`, nothing changes.

## Capabilities

### Modified Capabilities

- `local-server`: the preview and the read of a file for an analysis.

## Impact

- `cli/src/server/routes/fs.ts`, `cli/src/server/routes/files.ts`, and a new `cli/src/modules/project/analysis_links.ts`.
- `API_VERSION` stays, because the status and the error code are not new. A client that sends an `analysisId` can show its own text for `outside_project`.

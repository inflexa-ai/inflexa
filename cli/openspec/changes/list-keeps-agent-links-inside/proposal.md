# Proposal

## Why

The preview and the read of an analysis keep the links of an agent inside the project. The folder list and the search do not have this rule. Thus a view of an analysis can show the entries of a folder whose files it cannot open.

## What Changes

- `GET /api/v1/fs/list` with an `analysisId` gets the rule of the preview and of the read. A link in the workspace or in the download folder that leads outside the project gets 403 `forbidden` with `details.code` `outside_project`.
- A link of the person opens as before, for example a folder of large data on a different disk.
- The file picker sends an `analysisId` to the list, thus it gets the rule too. The person can open the folder of the target directly.
- The message of this 403 gives the reason and this way, for each of the three routes.

## Capabilities

### Modified Capabilities

- `local-server`: the folder list with an `analysisId`.

## Impact

- `cli/src/server/routes/fs.ts`.
- `API_VERSION` stays, because no request value and no response shape changes.

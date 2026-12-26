# Proposal

## Why

A person draws a line around a part of an image, a scan, or a cell map, and wants to find it again by its name. The harness keeps these regions for the files of a project, and the local server has no route for them.

A person renames and moves files. The harness finds a file by its path, thus a region needs a key that says which file it is, and not only where it is. The managed host has such a key, and the local app has none.

## What Changes

- New routes `GET` and `POST /api/v1/projects/:projectId/files/regions`, and `PATCH` and `DELETE /api/v1/projects/:projectId/files/regions/:regionId`, over the functions and the bodies of the harness.
- The server gives the harness a key for each file: the same key after a rename, and another one for a new file at an old path.
- New tables `file_keys` and `deleted_projects` in SQLite, with migration 20.

## Capabilities

### New Capabilities

- `file-keys`: the key of a file in the local app.

### Modified Capabilities

- `local-server`: the named regions of a file.
- `data-model-storage`: the table of the keys.

## Impact

- `src/server/routes/file_regions.ts` (new), `src/server/app.ts`, `src/server/source_queue.ts`, `src/modules/project/file_keys.ts` (new), `src/modules/harness/runtime.ts`, and `src/db/`.
- `API_VERSION` stays, because the routes are new.
- The harness 0.68.0.

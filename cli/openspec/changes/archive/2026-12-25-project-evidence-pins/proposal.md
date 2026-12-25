# Proposal

## Why

A person can find an important result again only in its own analysis. The managed host keeps pins of findings and files for a project, and the local server has no route for them. Thus the local app cannot show "Pin to project".

## What Changes

- New routes `GET` and `POST /api/v1/projects/:projectId/evidence-pins`, and `DELETE /api/v1/projects/:projectId/evidence-pins/:pinId`.
- New table `evidence_pins` in SQLite, with migration 19.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `local-server`: the pins of findings and files in a project.
- `data-model-storage`: the table of the pins and its index.

## Impact

- `src/server/routes/evidence_pins.ts` and `src/api/evidence_pins.ts` (new), `src/server/app.ts`, `src/types/evidence_pin.ts` (new), and `src/db/`.
- `API_VERSION` stays, because the routes are new.
- A CLI that knows only migration 18 refuses the migrated database. CLI 0.29.8 and earlier have no such check: they open a newer database with no message.

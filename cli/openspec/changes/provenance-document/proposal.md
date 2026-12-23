# Proposal

## Why

The lineage page of the managed host reads the signed provenance document of an analysis and derives the rows in the browser. The local app gets the same page. The local server gives renderings of the document, but not the document.

## What Changes

- `GET {A}/provenance/document` gives the stored PROV-JSON text with its chain hash and its signature.

## Capabilities

### New Capabilities

None.

### Modified Capabilities
- `local-server`: the route above.

## Impact

- `cli/src/api/provenance.ts` and `cli/src/server/routes/provenance.ts`. The route is new, thus `API_VERSION` does not change.

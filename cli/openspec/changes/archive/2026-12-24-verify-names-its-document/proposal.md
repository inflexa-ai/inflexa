# Proposal

## Why

A client shows the provenance document and the verdict on it, from two reads. The recorder can store a newer document between them. The answer of the check gave only a status, thus the client could show a verdict on a different document.

## What Changes

- `GET {A}/provenance/verify` also gives `chainHash`, the chain hash of the document that the server checked.

## Capabilities

### Modified Capabilities

- `local-server`: the answer of the check.

## Impact

- `cli/src/modules/prov/verify.ts`, `cli/src/api/provenance.ts`, `cli/src/client/provenance.ts`.
- `API_VERSION` stays, because the field is additive.

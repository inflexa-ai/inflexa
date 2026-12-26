# Proposal

## Why

The harness records each file that a step read. When nobody knows the version of the file, its hash is `unknown:{runId}/{stepId}`. A short hash of this text is the start of a run id, which a person reads as a checksum. A search for a run id also finds the file by its hash.

## What Changes

- The lineage and the summary of a run show such a file as `version not known`.
- The hash tiers of a lineage reference skip such a file. Its path still finds it.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `prov-lineage`: a file whose version is not known.

## Impact

- `cli/src/modules/prov/lineage.ts` and `cli/src/modules/prov/run_summary.ts`.
- The JSON of the two routes gives the hash as it is stored.

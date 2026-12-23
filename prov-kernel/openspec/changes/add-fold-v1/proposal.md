# Proposal

## Why

The provenance log (inflexa#1103) holds signed entries, and each entry holds one PROV-JSON delta. No code makes the document of an analysis from them. The document of today depends on the order of arrival: the last write gives the terminal status of a run (`src/document.ts`), thus a late pause can replace a completion. It also depends on the output order of `tsprov`, which is a peer dependency with a range.

The recorder (inflexa#1106) and the verifier (inflexa#1104) need the fold.

## What Changes

- New `createFoldV1` and `FOLD_V1` (`inflexa.ai/prov/fold/v1`): the entries of one analysis become one document. The bytes depend on the set of the entries only.
- New `applyProvEventDelta`: the delta of one event, with no state of an earlier event.
- New `divideDelta`: the parts of a delta that is too large for one entry.
- The golden corpus `vectors/fold.json`, and the section "The fold" in `vectors/README.md`.
- The delta of a `report_version_recorded` with `replaced` true has no generation, no attribution, and no specialization of the version. The event says that an earlier entry made the version. `applyProvEvent` does not change: it looks in the document.

Differences from the issue #1105:

- No slots of the log. The key (`scope`, `order`, `eventId`) decides between two values.
- No `ProvSeenState`, `seedProvSeenState`, `parseProvJsonChunk`, and `mergeProvChunks`. A delta that depends on a seen state differs between two recorders, and the log then refuses the second one.
- `fold(snapshot, tail)` is `fold(all)`, or the error `history`.
- The corpus runs in CI with the locked `tsprov`, and not with each version. The fold does not import `tsprov`, thus only a new delta can differ.

Two additions come from the review of inflexa#1134: the table of the formal attributes in `SPEC.md`, and a test that fails when `PROV_UNIFY_OPTIONS` changes.

## Capabilities

### New Capabilities

- `prov-log-fold`: the document of an analysis from the entries of its log, the delta of one event, and the division of a delta.

### Modified Capabilities

None. `applyProvEvent` and the documents of today do not change.

## Impact

- `prov-kernel` only. No recorder, no harness, no CLI, and no release.
- No new dependency. The fold does not import `tsprov`.
- The bytes of `golden-document.json` do not change.
- The verifier (inflexa#1104) and the recorder (inflexa#1106) call the new functions.

# Tasks

## 1. The fold

- [x] 1.1 `src/fold.ts`: `readDelta`, `createFoldV1`, `FOLD_V1`. Verify: F1 to F15, F18.
- [x] 1.2 `divideDelta`. Verify: F10, F14, F19.

## 2. The delta of one event

- [x] 2.1 `applyProvEventDelta` in `src/events.ts`. Verify: the scenarios of "The delta of one event depends on the event only".
- [x] 2.2 The delta of a `report_version_recorded` reads `replaced`, in `src/events.ts` and `SPEC.md`. Verify: the scenario of the version, and `applyProvEvent` keeps the edges of a replaced version that the document does not hold.

## 3. The corpus

- [x] 3.1 `vectors/fold.json` and "The fold" in `vectors/README.md`. Verify: F16, F17, and a failure with tsprov 0.6.0.
- [x] 3.2 The property tests with two and three writers (T5). Verify: F2, F10 to F13, F19.
- [x] 3.3 The golden document fails when `PROV_UNIFY_OPTIONS` changes (K6 of inflexa#1134).

## 4. The package

- [x] 4.1 `index.ts`, `README.md`, `CLAUDE.md`, `SPEC.md`, the smoke script.
- [x] 4.2 The measurement at the production size. Verify: F15, and the numbers in the PR.

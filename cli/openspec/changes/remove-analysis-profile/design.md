# Design

## Decisions

### D1. The fields go, they are not `null`

A field that is `null` for each analysis is a promise that nothing keeps. API 12 has no release, thus no client loses a field that it had.

### D2. A profile of a source is no reason to wait

The count of live profiles read the ledger of the analysis profile, thus it was 0 for each source profile. A stop of the server does not lose a source profile, because DBOS recovers it at the next start. Thus the count goes, and nothing replaces it.

### D3. No reconcile at the start

The pass of a source marks it for a profile when the profile is absent, `pending`, or `failed`. The harness gives `failed` for a row whose workflow ended, also when nothing repaired the row. Thus the pass needs no change, and a refresh reaches a dead profile the same as a failed one.

### D4. The gauge of the agent switch

`noteDataProfileState` marked a profile of an analysis as agent work. No caller is left. A switch of the model during a source profile acts as before.

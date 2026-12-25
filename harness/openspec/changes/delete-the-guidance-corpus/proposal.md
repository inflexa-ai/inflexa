## Why

The harness holds a corpus of the guidance documents of the FDA and the ICH. A task downloads the documents, pays for their embeddings, and stores them. No tool and no agent reads the result. A host that starts the task at its boot pays for nothing.

## What Changes

- The library of the corpus, its downloads, the refresh task, and the refresh at the boot go, with their tests.
- A migration drops the table `cortex_regulatory_chunks` with its rows and its indexes.
- **BREAKING** for a host that imports `tasks/refresh-regulatory-corpus`, `tasks/regulatory-corpus-boot-refresh`, or `lib/regulatory-corpus` by a deep path: these modules are gone.

The tool `search_regulatory_approvals` stays. It asks a service for approved drugs and never read this table.

## Capabilities

### Modified Capabilities

- `postgres-storage-backend`: the refresh of the corpus holds no connection any more, and the state schema has no table of the corpus.
- `analysis-purge`: the exclusion of the shared corpus goes.

## Impact

`harness/src/lib`, `harness/src/tasks`, and `harness/src/state/migrations`. No route and no behavior of an agent changes. A host removes its call of the refresh in the same change that takes this release.

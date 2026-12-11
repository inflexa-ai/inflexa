# Tasks

## 1. The field

- [x] 1.1 (Stonebraker: the query) The page statement of `listThreads` reads `rendered_document_hash IS NOT NULL`, and the state `draft` of `ReportPageState` carries `rendered`. Make sure with a thread-store test of the scenarios "A report with no page", "A report with a draft", "A draft with a rendered page", and "A draft that changed after its render", with a real Postgres. The test of "The state adds no statement" stays green.

## 2. Close

- [x] 2.1 Run `bun run typecheck`, `bun run lint`, `bun run format:check`, and the changed test file through `bell-labs permit --`.

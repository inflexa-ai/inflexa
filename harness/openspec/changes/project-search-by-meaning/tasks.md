# Tasks

## 1. Measure

- [x] 1.1 Measure the similarities of bge-small, with searches that must find nothing. Choose the value.
- [x] 1.2 Record in `design.md` the ranks of the 22 searches of the change `search-by-words` before and after the rule.
- [x] 1.3 Measure `text-embedding-3-small` with the same searches, and give it its value.

## 2. The session of a project

- [x] 2.1 Move `ProjectScope` and `ReadScope` to `auth/types.ts`, and give `ResolvableSession` a `ReadScope`.
- [x] 2.2 `embed` takes a `ResolvableSession`. A test proves that the hook gets the project, and that a failure names it.

## 3. The weak hits

- [x] 3.1 The statement applies the lowest similarity, or the limit of 5. Tests over the database.
- [x] 3.2 `minSimilarity` on `EmbeddingProvider` and its deps, on the query of `searchReadableFiles`, and in `workspace_search`, with the text of the tool.

## 4. The name of the owner

- [x] 4.1 `ownerName` on `ReadableFileHit`. Tests for a project session, an analysis session, and an index root session.

## 5. Proof

- [x] 5.1 The types, the lint, and the tests of the changed packages pass. CI runs the full suites.

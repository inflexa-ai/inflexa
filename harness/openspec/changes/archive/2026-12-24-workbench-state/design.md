## Context

A host gives `GET` and `PUT` for the workbench of an analysis. It takes the person from the session and checks the access. Refer to `proposal.md` for the reason. The shape of the state belongs to the page.

## Goals / Non-Goals

**Goals:** no window overwrites a state that it did not read, also when two windows write at the same time.

**Non-Goals:** a merge of two states, a check of the content of the state, a workbench of a project, a route, and a client.

## Decisions

1. **One statement decides each write.** A write with revision 0 inserts and does nothing on a conflict. Each other write updates the row only while the row holds that revision. The row lock of Postgres orders two writes, thus no transaction and no advisory lock is necessary. An upsert for the two cases was rejected: a write with revision 5 for an absent row would then make a row.
2. **The current revision of a stale write comes from a second read.** The write did not land, thus the read decides nothing. It can only give a later revision, and the caller reads the row again in each case.
3. **The store measures the state one time, as the UTF-8 bytes of its compact JSON.** The page can measure the same value. The table holds no second limit.
4. **The table has no foreign key to `cortex_analysis_state`.** An analysis with no plan has no row there, and it has a workbench.
5. **The primary key is (`analysis_id`, `user_id`).** It serves the read, the write, and the purge, thus no other index is necessary.
6. **The store keeps the format number and does not act on it.** The page decides what to do with an unknown format. An old page cannot overwrite a newer state, because its revision is stale and its next read gives the newer format.
7. **The package root exports the contract of the store.** Each function takes the pool of the host first.
   - `readWorkbenchState(pool, analysisId, userId)` gives `{ revision, format, state }` or `null`.
   - `writeWorkbenchState(pool, { analysisId, userId, revision, format, state })` gives the new revision. Its errors are `{ type: "stale_revision", revision }`, `{ type: "state_too_large", bytes, maxBytes }`, `{ type: "state_too_deep", maxDepth }`, or a `DbError`.
   - `MAX_WORKBENCH_STATE_BYTES` is the limit.
8. **The column is `json`, not `jsonb`.** A cell of a table, a filter text, or a file name can hold U+0000 or half of a surrogate pair. `jsonb` refuses both, thus the page could never save such a state. `json` keeps the text as it came, and no statement reads inside the state.
9. **One fixed limit of 100 levels applies to the text of the state.** `JSON.stringify` throws at about 6200 levels in Node and at about 40000 in Bun. Postgres refuses the text between 10000 and 20000 levels. A catch of the throw alone was rejected: a host on Bun would then get a database error. The store counts the open brackets of the text, after the check of the size. Thus the count reads at most 256 KiB, and it sees what Postgres gets. A walk of the object was rejected: it costs more than the serialization, and it does not see the result of a `toJSON`.

## Risks / Trade-offs

- [A write that starts before a purge and lands after it leaves a row] → The host stops the work of an analysis before the purge, as `analysis-purge` says.

## Migration Plan

The migration adds one table and reads no other table. The earlier release does not name the table.

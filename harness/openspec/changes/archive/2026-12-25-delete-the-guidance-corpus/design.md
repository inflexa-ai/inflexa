## Context

The only reader of the corpus is `searchByEmbedding`, and no source file of the harness calls it. A comment of the baseline migration says that no tool consumes the corpus.

## Decisions

- **Delete, and build no tool.** Nobody asked for a search of guidance documents. The history in git keeps the code if somebody does.
- **A new migration drops the table.** A migration never changes after a release (`harness/src/state/migrations/index.ts`), thus the baseline stays as it is. A new database makes the table empty and drops it in the same migration run.
- **The drop has no copy of the rows.** The documents are public, and a download gives them again.
- **The helpers for PDF text, HTML depth, and names stay.** Other tools call them. No dependency goes.
- **The test of an optional index keeps the index of the baseline.** The statement still runs in each new database, thus the test still proves the rule of the savepoint.

## Risks

- An earlier release that still runs after the migration fails in its refresh. The refresh does not block the boot and has no reader. A host stops each replica of the earlier release before this one starts.

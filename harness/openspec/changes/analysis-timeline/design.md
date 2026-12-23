# Design

## Context

The managed host reads the timeline with one statement: a branch for each kind, each cut to `limit + 1` rows by its own keyset, under one `UNION ALL`. Its route holds the cursor form and cuts the extra row. The shape and the statement are proven there.

## Decisions

**The harness gives the page, not the rows.** The rows carry a cursor time and one extra row, and each host would write the same cut and the same cursor form again. `queryAnalysisTimeline(pool, analysisId, { limit, kinds, cursor })` gives `{ events, nextCursor }`. The host parses its query values and clamps the limit.

**The cursor stays opaque and keyset.** It is base64url of `<microseconds>:<id>`. The order is `(time, id)` descending, and the id is compared with `COLLATE "C"`. Thus a new event never moves an older page, and a tie does not depend on the locale of the database. A bad cursor is an error of its own type, `invalid_cursor`, because a host answers it with a 400. Each query is scoped by the analysis, thus a cursor that a caller made shows nothing else.

**No new index.** The read of the newest figures takes 1.3 ms for 5,000 figures of an analysis beside 100,000 items (measured in the managed host). A migration for it has no case yet.

## Risks

- The titles come from the stored plan and the thread as they are now. A renamed report shows its new name on an old event.

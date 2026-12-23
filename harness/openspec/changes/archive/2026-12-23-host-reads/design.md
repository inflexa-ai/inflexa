# Design

## Context

See proposal.md for the motivation. These facts of the code shape the approach:

- `searchFiles` (`state/file-search.ts`) is one SQL statement over a reach. It knows no session. The access decision, the ask of the port, the second search, and the output places live in the `execute` of `workspace_search`.
- `ReadAccess` is the one component that decides a read, and the embedder answers it through `resolveProjectView`. That port already is "the access decision of the host for each analysis".
- `Scope` names an analysis or an index root. Sandboxes, leases, billing, catalogs, and labels switch on it.
- An embedder makes the `ReadAccess` and holds the pool. Thus a route can call an exported function, with no new member of the runtime.

## Goals / Non-Goals

**Goals:** one place for the rules of the search, one access decision, and reads whose cost has a bound.

**Non-Goals:** the routes of a host, a UI, an embedding for a person, another rank for the agent, and a new index of the search.

## Decisions

### 1. The function lives beside `ReadAccess`, and the tool keeps only its form

`workspace/file-search.ts` exports `searchReadableFiles({ pool, readAccess, logger? }, session, query)`. It gives `{ hits, nextCursor }`. Each hit holds the `FileHit` of the statement and the `ReadTarget` of its decision. The tool embeds the query, calls the function, adds the source of a download, and makes the form that the model reads. The bound of the items and its warning move into the function.

- *A callback for the access decision, given by the route:* each host would write the rule of the hidden directory, the marker, and the check of the index roots again.
- *The form of the tool as the answer:* it is made for a model. A host needs the owner and the path apart to open a file.

### 2. The scope of a project goes into the view, not into `Scope`

A project page has no analysis. A new member of `Scope` reaches each sandbox, lease, and bill, where a project is no valid answer. Thus only the port, and `allows`, `view`, and `reader` of `ReadAccess` take a `ReaderSession`, whose scope is `ReadScope = Scope | { kind: "project", projectId }`. `ViewSession` keeps its `Scope`, thus the port `HostFiles` of an embedder never gets a project. A caller that has a `Scope` changes nothing. An embedder that realizes the port must answer the new kind, and the compiler tells it.

- *A session in any analysis of the project:* that analysis would be the own one, with no marker, and a project with no analysis could not search its drives.

The reach of the statement is the list of the readable analyses, the list of the index roots, and the output places. It has no kind: a session of an index root has an empty list of analyses.

### 3. The cursor is the position of the last match that the statement gave

With no embedding, the order is the rank (column, path), then the key, then the owner. The scope of the key and the kind of the owner break the last ties, thus the order is total. The cursor holds that position, and the next page starts after it, inside `exact`. It names the last match of the page, and a page has a cursor only when a match follows it: the statement reads one match past the limit. The text form of a cursor is not secret, thus it must name only a file that the reader can read (decision 4).

A search with an embedding takes no cursor: `cursor` and `vector` exclude each other in the type. Its hits are a cut of a rank, and pages of it would need a new embedding or a stored one.

The timeline, the preferences, and the search share one text form of a cursor: base64url with a length limit, a check that it encodes back to itself, and no NUL. It moves from `state/timeline.ts` into `lib/cursor.ts`, with the type `InvalidCursor`. A cursor of the timeline keeps its content.

### 4. The analyses are decided before the statement

The search reads the ids of the analyses of the project, asks the port for those that the list of the view does not name, and gives the statement only the readable ones. The port does not change. A decision after the statement cannot give this rule: a page can end at a match of an analysis that the reader cannot read, and the cursor then names its path.

One answer for each analysis serves the whole search. `ReadAccess.reader(session, analysisIds)` asks the port and gives a reader for that session: its view gives the reach and the output places, and its `decide` decides the hits with no other call of the port. No view goes into `ReadAccess` from outside, thus no caller can decide with a view that no check has seen. Thus a right that ends during a search moves nothing between the statement and the decision, no analysis costs two asks, and the statement runs one time.

The cost is one ask for each 50 analyses that the list of 50 does not name, at most 4 at a time, and none after a failed one. A project with more than 2,000 analyses gives the error `too_many_analyses` with the limit, and no ask. A cut list would hide files with no word.

The place of each asked analysis goes into the statement too. Thus a search for only `project-file` hides the copy of an output of an asked analysis, the same as of a listed one. Before, the agent got that copy.

- *An ask only for the analyses of the hits, and a statement again without the unreadable ones:* each statement can meet a new unreadable analysis, thus the count of the statements has no bound but the count of the analyses.
- *A second ask for the decision of the hits:* a right that ends between the two asks leaves the path of the dropped file in the cursor.
- *A cursor from the last readable hit:* a page with no readable hit has none.
- *An encrypted cursor:* it needs a secret that the harness does not have.

`ReadAccess` still makes the path and the marker of each hit.

#### An unreadable output and its copy

The statement never joins an analysis to a drive file for a reader that cannot read the analysis. The drive file is then a file of the drive: its own path and columns, no note, no run, and no marker. It is a hit exactly when the view holds the drive, because the person can open the same file in the drive. When the view does not hold the drive, the reach does not hold it.

#### The cost of a search

A page costs the same at each position, and the cost grows with the files of the reach. The numbers of this decision are for a search by name, with the default settings of PostgreSQL (`shared_buffers` 128 MB, `work_mem` 4 MB). A restart clears only the shared buffers, not the file cache of the system, thus the column "after a restart" is no cold disk. Measured on PostgreSQL 18 with 1,050,000 items and 200,000 notes, a limit of 20, median of 9, with the buffers of `EXPLAIN (ANALYZE, BUFFERS)`:

| Reach | Warm | Buffers hit / read | After a restart |
| --- | --- | --- | --- |
| 10 analyses, 50,000 files, the first page | 80 ms | 4,792 / 0 | 94 ms |
| The same, after 30,000 matches | 77 ms | 4,792 / 0 | 91 ms |
| The same with a drive that holds a copy of each file | 121 ms | 11,313 / 0 | 150 ms |
| 100 analyses, 500,000 files, the first page | 548 ms | 16,200 / 50,198 | 630 ms |

The copies are left out with `NOT EXISTS`, which Postgres runs as an anti-join that can go to the disk (the temporary blocks in the table). With `NOT IN`, a list of copies that does not fit in the hash memory is read through for each file. Measured on 1,000,000 items (2,000 analyses of 250 files, and a copy of each in a drive), a limit of 20, median of 3:

| Reach | `NOT IN` | `NOT EXISTS` | `NOT EXISTS` after a restart | Buffers hit / read | Temporary blocks written |
| --- | --- | --- | --- | --- | --- |
| 200 analyses, the first page | 726 ms | 663 ms | 718 ms | 14,644 / 47,139 | 1,183 |
| 200 analyses, a deep page | 865 ms | 673 ms | 705 ms | 17,008 / 44,775 | 0 |
| 2,000 analyses, the first page | no end in 60 s | 1,450 ms | 1,627 ms | 18,929 / 89,040 | 10,128 |
| 2,000 analyses, a deep page | no end in 60 s | 1,593 ms | 1,424 ms | 18,899 / 89,070 | 7,739 |
| 2,000 analyses, only `project-file` | not measured | 1,128 ms | 1,274 ms | 18,733 / 89,068 | 0 |

The two forms differ only for a NULL, and there is none. The owner and the path are `NOT NULL` in the items and in the notes, and a place has a text for its index root and its folder. 48 searches of 200 analyses gave the same rows with the two forms. The ids of 2,000 analyses take 0.4 ms, and the first 2,001 of 20,000 take 0.3 ms.

A bitmap scan of the items and the check of their columns take most of the time, and the count of the items takes a third. The spec states a bound of 50,000 files, and a search past it logs a warning and gives its hits.

- *An error past the bound:* the agent of a large project loses the search that it has today. A host that serves many persons limits its own route.

### 5. The datasets of an analysis are counted as datasets and files

`queryDatasetTotalsByAnalyses` gives `{ analysisId, datasets, files }`. A host that counts files shows `total - files + datasets` items. One number, the sum of `members - 1`, hides that rule in the harness and does not say what it counts. The read cannot know which files a host stored: only the host knows an upload that failed.

There is no new index. Measured on PostgreSQL 18 with 1,000,000 items (200 analyses of 5,000 files, 3 datasets each), warm, median of 9, on one database for the two columns:

| Analyses in the list | No new index | A partial index on the datasets |
| --- | --- | --- |
| 1 | 0.9 ms | 0.3 ms |
| 50 | 17 ms | 0.4 ms |
| 200 | 37 ms | 0.6 ms |

The cost grows with the items of the listed analyses. The caller gives a page of analyses, thus the page is the bound. A second measurement, on the database of decision 4, gives 18 ms and 10,006 buffers for 50 analyses (a scan of the index of the runs), and 50 ms and 40,305 buffers for 200 (a parallel scan of the table). After a restart of the database, with empty shared buffers, it is 20 ms and 54 ms.

### 6. The preferences are read newest first by one function

One store function gives the newest `limit` preferences before a position, active ones only or all. The card (20), a page of `about-me`, and a recall (1,000) use it. Newest first puts what the system learned last on the first page. The position is the `seq` of the row, thus a new preference never moves an older page.

`limit` of the view is required. A default would cut the list of a caller that reads no cursor, with no word.

A row is active when no other row names it in `supersedes_id` or `drops_id`. A foreign key and the check of a write make each named row older than the row that names it, thus no comparison of `seq` is necessary. The read collects the named ids one time and excludes them by a hash. The query of today groups the changes and joins them, and the planner can pick a nested loop for that join. Measured on PostgreSQL 18, with 20,000 rows of other people, median of 15, on a busy machine:

| Rows of the person, half of them replaced | The read of today, all rows | Its join with a filter and a limit of 51 | The hash, limit of 51 |
| --- | --- | --- | --- |
| 100 | 0.6 ms | 0.4 ms | 0.3 ms |
| 1,000 | 1.5 ms | 1.0 ms | 0.5 ms |
| 10,000 | 804 ms | 9 ms | 3.6 ms |

A page of 51 beside 10,000 rows reads 539 buffers, and takes 4.1 ms warm and 5.0 ms after a restart. When each newest row is replaced, the numbers for 10,000 rows are 904, 308, and 6.7 ms. The cost of a page still grows with the rows of the one person, and the growth is linear.

- *Two `NOT EXISTS`:* the same rows, and 6.8 and 12 ms for 10,000.
- *An `active` column:* a write of two rows for each replacement, and a migration, for a read that costs a few milliseconds.

The write of a preference uses the same join to find an equal active preference. It takes the same rule of an active row, thus the rule has one text.

### 7. The notes of a list of paths are the own notes of the files

`queryFileNotes(pool, analysisId, paths)` gives a map from the path to its `FileNote`. It lives beside the writes of the notes in `state/file-notes.ts`, and pages its list like `queryDatasets`. It takes 0.6 ms and 81 buffers for 100 paths beside 200,000 notes, on the primary key.

`FileNote` gets an optional `title`. No agent writes one now, and no column holds one, thus the read never gives it. The type has it from the start, thus the clients choose their order one time: the title, else the description, else the file name. A later change adds the column and the writer.

- *The note of the group for a file with none:* a person reads "one figure for each gene" as the title of one figure. The clients show the file name for such a file, thus the read gives nothing for it.
- *The note on the entries of `queryArtifactPage`:* a host that lists its files from another service does not call that read.

## Risks / Trade-offs

- [A project past 2,000 analyses has no search, where the agent has one today] → The error names the limit. 2,000 analyses are 40 asks of the port for one search.
- [The port gets a new kind of scope] → It is a compile error for an embedder, not a wrong view. The proposal and the pull request name it.
- [A recall ranks only the newest 1,000 preferences] → The observer adds at most 5 in one pass, thus the bound is far from a real person.

## Migration Plan

No table and no index changes. An embedder answers the scope of a project in its port, and gives a `limit` to `about-me`, when it takes the release. A return to the release before needs no step.

# data-model-db-access Specification

## Purpose
The typed, `Result`-returning read/write layer over the data-model tables — columnar row mapping, id-or-name resolution in one id-priority query, targeted updates, and count/recovery helpers — with no filesystem access or business logic.

## Requirements

### Requirement: Columnar row mapping

For each entity table, the access layer SHALL define a `COLS` column-list constant, a `Row` type mirroring the SQL columns, and a `fromRow` mapper, reading typed columns directly (NOT `SELECT data` + `JSON.parse`). The `COLS` list, the `Row` type, and `fromRow` SHALL follow the identity → core → foreign-key ordering. A name column read back from the DB SHALL be re-branded with `asStr256` (a trusted source).

#### Scenario: Reads map columns, not a blob

- **WHEN** an anchor, project, or analysis is read
- **THEN** the query selects the `COLS` list and `fromRow` builds the entity from typed columns, with no JSON parse of a `data` column

### Requirement: Anchor read and write functions

The system SHALL provide `getAnchor(id)`, `listAnchors()`, `insertAnchor(anchor)`, `updateAnchorCachedPath(id, cachedPath)`, `touchAnchor(id)`, and `deleteAnchor(id)`, all returning `Result<…, DbError>`. `touchAnchor` SHALL update `last_seen` only (the sighting heartbeat), never `updated_at`; `updateAnchorCachedPath` SHALL update `cached_path` and bump `updated_at`.

#### Scenario: Insert then read back an anchor

- **WHEN** `insertAnchor(anchor)` succeeds and `getAnchor(anchor.id)` is called
- **THEN** it returns `ok` with the same `Anchor` fields
- **AND** `getAnchor` of an unknown id returns `ok(null)`

#### Scenario: Touch is a heartbeat, not a data edit

- **WHEN** `touchAnchor(id)` is called
- **THEN** the row's `last_seen` advances and `updated_at` is unchanged

#### Scenario: Delete an anchor

- **WHEN** `deleteAnchor(id)` is called
- **THEN** a subsequent `getAnchor(id)` returns `ok(null)`

### Requirement: Analysis read and write functions

The system MUST give `listAnalyses()`, `listAnalysesByAnchor(anchorId)`, `listAnalysesByProject(projectId)`, `getAnalysis(id)`, `insertAnalysis(analysis)`, `renameAnalysis(id, name)`, `updateAnalysisProject(id, projectId)`, `recordAnalysisActivity(id, atMs)`, and `deleteAnalysis(id)`, all returning `Result<…, DbError>`. `projectId` MUST be a string in `insertAnalysis` and `updateAnalysisProject`. Each of the two MUST run in one `IMMEDIATE` transaction that reads the row of the named project before it writes, and MUST give `null` on the ok channel when that row is gone. `insertAnalysis` with source paths MUST call the body of `addItems` inside its own transaction, and MUST hold no second copy of its statements. A failure of the transaction MUST write no project, no analysis, no source, and no item. A foreign-key refusal that remains (the anchor) MUST stay a `constraint_violation` of kind `foreign_key`, and MUST NOT read as a missing project. The three list functions MUST order by `created_at` descending. There MUST be no `archiveAnalysis` (no archive feature). `getAnalysis` MUST match the exact id only, never a name or a slug, and MUST give `null` when no row has the id: the local server reads it for an id that a route path carries, where a name hit would be wrong. A reference that a person types still goes through the id-or-name resolver.

The `last_activity_at` column of an analysis MUST never be lower than its `updated_at`. `insertAnalysis` MUST write `last_activity_at` equal to `created_at`. Each write that sets `updated_at` of an analysis row MUST raise `last_activity_at` to at least that time in the same statement: `renameAnalysis` and `updateAnalysisProject`. `recordAnalysisActivity(id, atMs)` MUST be one `UPDATE … SET last_activity_at = MAX(last_activity_at, ?) WHERE id = ?`. It MUST leave `updated_at` as it is, and it MUST return the rows-changed count (`0` when no such analysis exists).

#### Scenario: Insert then list an analysis

- **WHEN** `insertAnalysis(analysis)` succeeds
- **THEN** the row's columns equal the entity's fields and it appears in `listAnalyses()`
- **AND** its `last_activity_at` equals its `created_at`

#### Scenario: List by anchor and project, newest first

- **WHEN** analyses exist under anchor A and project P
- **THEN** `listAnalysesByAnchor(A)` returns those homed at A and `listAnalysesByProject(P)` those grouped under P, each ordered by `created_at` descending

#### Scenario: Targeted project update signals not-found

- **WHEN** `updateAnalysisProject(id, projectId)` runs and the project row exists
- **THEN** it issues one `UPDATE` that sets `project_id`, `updated_at`, and the raised `last_activity_at` for `WHERE id = ?`, and returns the rows-changed count (`0` when no such analysis exists)

#### Scenario: A missing project is not a constraint error

- **GIVEN** no project row `p9`
- **WHEN** `insertAnalysis` runs with the project `p9`, and `updateAnalysisProject(a1, p9)` runs
- **THEN** each gives `null` on the ok channel, and no row changes

#### Scenario: A missing anchor is not a missing project

- **GIVEN** project `p1`, and an anchor row that a prune deleted
- **WHEN** `insertAnalysis` runs with the project `p1` and that anchor
- **THEN** it gives a `constraint_violation` of kind `foreign_key`, not `null`

#### Scenario: A creation with source paths makes the source

- **GIVEN** an anchor with no folder project
- **WHEN** `insertAnalysis` runs with no named project and the source paths `/a/x/counts.csv` and `/b/y/counts.csv`
- **THEN** the new project has one source with the entries `counts.csv` and `y/counts.csv`

#### Scenario: A failed creation writes no item

- **GIVEN** project `p1`, and an anchor row that a prune deleted
- **WHEN** `insertAnalysis` runs with the project `p1`, that anchor, and the source path `/data/x`
- **THEN** it gives a `constraint_violation` of kind `foreign_key`, and no source and no item of `p1` is new

#### Scenario: An id lookup never matches a name

- **WHEN** `getAnalysis("trial")` runs and an analysis has the name `trial` but a different id
- **THEN** it returns `null`

#### Scenario: An activity record never lowers the time

- **GIVEN** an analysis whose `last_activity_at` is `T`
- **WHEN** `recordAnalysisActivity(id, T - 1000)` runs
- **THEN** `last_activity_at` stays `T`, and `updated_at` does not change

### Requirement: Resolve an id-or-name reference in one query

The system SHALL provide `findAnalysesByRef(ref: IdOrName)` and `findProjectByRef(ref: IdOrName)`, each resolving in a SINGLE id-priority query — never fetch-by-id-then-by-name. `findAnalysesByRef` SHALL return the candidate set ordered `(id = $ref) DESC, created_at DESC` so an exact id sorts first and the caller can detect a name/slug collision (more than one row, none by id). `findProjectByRef` SHALL return the single best match (`projects.name` is `UNIQUE`).

#### Scenario: Exact id wins over name

- **WHEN** `findAnalysesByRef(ref)` is called and `ref` is an exact analysis id
- **THEN** that analysis sorts first in the returned candidates

#### Scenario: Ambiguous name surfaces as multiple candidates

- **WHEN** `ref` matches several analyses by name/slug and none by id
- **THEN** the result has more than one row and the caller treats it as ambiguous

#### Scenario: Project resolved by id or unique name

- **WHEN** `findProjectByRef(ref)` is called
- **THEN** it returns the single project whose `id` or `name` equals `ref`, or `null`

### Requirement: Project create helper mints ids inline

The system SHALL provide `createProject({ name, description, tags })`, minting `id = randomUUIDv7()` and timestamps inline and persisting the row. `createProject` SHALL rely on the `projects.name` `UNIQUE` constraint, surfacing a duplicate as a `constraint_violation` (`unique`) for the caller to translate.

#### Scenario: Duplicate project name trips the constraint

- **WHEN** `createProject` is called with a name that already exists
- **THEN** it returns a `constraint_violation` error of constraint `unique` (no second row is created)

### Requirement: Entity insert functions do not mint ids

`insertAnchor` and `insertAnalysis` SHALL persist the fully-formed entity passed by the caller and return it, minting no ids in this layer (the caller mints inline with `randomUUIDv7()`). The caller SHALL also mint the id of the folder project that `insertAnalysis` can make, the id of the source that `addItems` can insert, and the id of each new item.

#### Scenario: Insert persists the caller-supplied id

- **WHEN** `insertAnalysis(analysis)` is called
- **THEN** the row's id equals `analysis.id` (no new id is generated in this layer)

### Requirement: Paged reads serve the lists of the local server

The system MUST give one paged read for each list that the local server gives: `listAnalysisPage({ projectId, sort, limit, offset })`, `listProjectPage({ limit, offset })`, `listItems(projectId, { limit, offset })`, and `listPins({ limit, offset })`, each returning one page and the count of all rows of the filter. `listAnalysisPage` MUST give each analysis with the cached path of its anchor and its `last_activity_at`. It MUST keep an analysis whose anchor row is gone, with a `null` path. `listProjectPage` MUST give each project with its analysis count in the same statement, never one count query for each project. The project page, and the analysis page with the sort `created`, MUST order newest first by `created_at`. The analysis page with the sort `activity` MUST order newest first by `last_activity_at`, through the index of that column. The pin page MUST order oldest first by `created_at`. Each order MUST break a tie with `id`, so two pages never overlap. `listItems` MUST give at most 200 items of the Local files source of the project, in the order of `entry_key`. It MUST sort and skip the offset on the partial `idx_source_items_live`, thus a tombstone costs a page nothing,, with no temporary B-tree, before it joins the rows of the page. It MUST give each live item with its id, its `created_at`, its path, its entry, its kind, and its row of `source_item_states`: the state, the rule, the reason, and the counts. It MUST read no report. The state MUST be NULL for an item with no pass. A project with no source MUST give no item and a total of 0.

The system MUST give `getProjectSource(projectId)`: the Local files source of the project with its count of live items, its `source_states` row, and the counts of its report (`json_extract(report, '$.counts')`), and no path of the report, in one statement. It MUST give `null` when the project has no source, and MUST give a source with no state row with no state.

The system MUST give `getProjectWithCount(id)`. It gives the project with exactly this id and its analysis count in one statement, or `null` when no row has the id. A name MUST NOT match.

#### Scenario: A project page counts in one statement

- **GIVEN** two projects, one with two analyses
- **WHEN** `listProjectPage({ limit: 100, offset: 0 })` runs
- **THEN** it returns both projects with the counts 2 and 0, and a total of 2, from one statement

#### Scenario: Pages do not overlap on a shared creation time

- **GIVEN** three analyses with the same `created_at`
- **WHEN** two pages of size 2 are read
- **THEN** each analysis appears on exactly one page

#### Scenario: The activity order

- **GIVEN** an older analysis with a newer `last_activity_at`
- **WHEN** `listAnalysisPage` runs with the sort `activity`
- **THEN** the older analysis comes first

#### Scenario: One project with its count

- **GIVEN** a project with two analyses
- **WHEN** `getProjectWithCount(id)` runs with its id
- **THEN** it returns the project with a count of 2, and `null` for an unknown id

#### Scenario: The pin page

- **GIVEN** a pin of `/b`, and then a pin of `/a`
- **WHEN** `listPins({ limit: 1, offset: 0 })` runs
- **THEN** it returns the pin of `/b` and a total of 2

#### Scenario: An item page reads the state of each item

- **GIVEN** the source of `p1` with the items of the entries `a`, `b`, and `c`, a row of `a` with the state `refused`, a row of `b` with the state `unreachable` and its reason, no row of `c`, and a tombstone of the entry `d`
- **WHEN** `listItems(p1, { limit: 10, offset: 0 })` runs
- **THEN** it returns `a` with its rule, `b` with its reason, and `c` with no state, and a total of 3

#### Scenario: An item page follows the key

- **GIVEN** the source of `p1` with the items of the entries `b`, `A`, and `c`
- **WHEN** `listItems(p1, { limit: 2, offset: 0 })` runs
- **THEN** it returns `A`, then `b`, and a total of 3

#### Scenario: An item page has a bound

- **WHEN** `listItems(p1, { limit: 500, offset: 0 })` runs on a source of 1,000 items
- **THEN** it returns 200 items

#### Scenario: An item page needs no sort and reads no report

- **WHEN** `EXPLAIN QUERY PLAN` runs on the page statement of `listItems`
- **THEN** the plan searches `idx_source_items_live` in a co-routine, has no `USE TEMP B-TREE`, and reads no `source_reports`

#### Scenario: The source of a project

- **GIVEN** project `p1` with no source, and project `p2` with a source of 3 live items, 1 tombstone, and no state row
- **WHEN** `getProjectSource(p1)` and `getProjectSource(p2)` run
- **THEN** the first gives `null`, and the second gives the source with the item count 3 and no state

### Requirement: Seen mark and analysis name functions

The system MUST give these functions, each returning `Result<…, DbError>`:

- `recordRunSeen(runId, analysisId, atMs)`: one `INSERT` of a seen mark that keeps an existing mark. It MUST return the rows-changed count: `1` for a new mark, and `0` when the run has a mark. A second call MUST keep the first `seen_at`.
- `getRunSeenBaseline()`: the `since` of the seen baseline, or `null` when no baseline row exists, in one statement.
- `listSeenRunIds(runIds)`: the ids of the list that have a seen mark, as a set, in one statement. An empty list MUST give an empty set and send no query.
- `listAnalysisNames(ids)`: the name of each analysis of the list that has a row, as a map from the id to the name, in one statement. An id with no row MUST have no entry. An empty list MUST give an empty map and send no query.

#### Scenario: A second mark keeps the first time

- **GIVEN** a seen mark of run `r1` at time T
- **WHEN** `recordRunSeen("r1", "a1", T + 1000)` runs
- **THEN** it returns 0, and the `seen_at` of the mark stays T

#### Scenario: The seen baseline

- **GIVEN** the baseline row
- **WHEN** `getRunSeenBaseline()` runs
- **THEN** it returns the `since` of the baseline

#### Scenario: The seen marks of a list

- **GIVEN** marks of runs `r1` and `r2`
- **WHEN** `listSeenRunIds(["r1", "r3"])` runs
- **THEN** it returns `r1` only, from one statement

#### Scenario: The names of a list

- **GIVEN** analyses `a1` named `trial` and `a2` named `bulk`
- **WHEN** `listAnalysisNames(["a1", "a2", "gone"])` runs
- **THEN** it returns `a1` to `trial` and `a2` to `bulk`, with no entry for `gone`, from one statement

### Requirement: Pin functions

The system MUST give these functions, each returning `Result<…, DbError>`:

- `addPin({ path, label, isDir })`: it mints the id and the times, and inserts the pin in one statement. When a pin of the path exists, it MUST keep that pin and give it. The result tells a new pin from an existing pin.
- `removePin(id)`: one `DELETE` that returns the rows-changed count, `0` for an unknown id.

#### Scenario: A second add keeps the first pin

- **GIVEN** a pin of `/data/study` with the label `Study`
- **WHEN** `addPin({ path: "/data/study", label: "Other", isDir: true })` runs
- **THEN** it gives the first pin with the label `Study`, marked as an existing pin, and `picker_pins` holds one row

### Requirement: Recent file functions

The system MUST give these functions, each returning `Result<…, DbError>`:

- `recordRecentFile({ path, isDir, analysisId, cap })`: in one transaction, it inserts the row of the path in its scope, or moves `updated_at` of the existing row. Then it deletes the oldest rows of the same scope past `cap`.
- `listRecentFiles({ analysisId, limit })`: the newest `limit` rows of one scope, by `updated_at` with `id` to break a tie. A `null` `analysisId` is the machine scope.

#### Scenario: The cap of a scope

- **GIVEN** 3 rows of analysis `a1`, and 1 row of the machine scope
- **WHEN** `recordRecentFile` runs for a new path of `a1` with `cap` 3
- **THEN** `a1` holds 3 rows without its oldest row, and the machine scope still holds its row

### Requirement: Item read and write functions

The DB layer MUST give `getProjectOfAnchor`, `getSource`, `addItems(projectId, refs)`, `removeItem(projectId, itemId, at)`, `listTombstones(sourceId, after, limit)`, `deleteTombstones(itemIds)`, `markSourceBlocked(sourceId)`, and `listSourceIds`. Each read and each write of an item MUST read live items only (`removed_at IS NULL`), except the clash rule and the functions of a tombstone. `addItems` MUST run in one `IMMEDIATE` transaction with three statements, whatever the count of refs. It MUST make the Local files source of the project at its first add, with an upsert that gives the source id, and MUST write the time of the add into `updated_at` of the source. A failed add MUST write nothing. It MUST decide the entry of each new ref by source folder (C40), against the keys of the items of the source, each tombstone included, and of the earlier refs of the request. The key of an entry is its fold and then `/`:

- An added folder (`is_dir = 1`) takes its own path as its mount folder (`dir:<path>`) and its base name as its folder name; its entry is `<mountDir>`.
- An added file (`is_dir = 0`) takes its parent folder as its mount folder (`files:<parent>`) and the base name of its parent folder (or `root` when the parent is a root) as its folder name; its entry is `<mountDir>/<fileName>`. All live files from the same parent folder share one `<mountDir>`. A folder item and file items NEVER share one `<mountDir>`.
- When the folded folder name is free in the source, `<mountDir>` is that folder name (cut to 255 UTF-8 bytes if needed). When two distinct folders share a folded name (or a tombstone holds it), `<mountDir>` takes a short deterministic 8-hex SHA-256 suffix of its folder key (`{cut}-{hash8}`, at most 255 bytes). If even that clashes (for example an in-flight tombstone of the same folder or a case-clash between two files in one folder on Linux), the item takes a 12-hex suffix from its minted UUIDv7 id (`{cut}-{id12}`, at most 255 bytes).

The caller MUST mint an id for each ref. A ref whose path is a tombstone of the source MUST get a new row, with a new id and a new entry by the folder rule, because the tombstone keeps its entry while a pass removes its staged files. A ref whose path is a live item of the source already MUST keep its id, its entry, and its `created_at`, and MUST get the kind of this add in `is_dir`. `addItems` MUST give the id and the entry of each item. No other function MUST write `is_dir`. `removeItem` MUST set `removed_at` of the live item with that id in one statement when it belongs to a source of the project, and MUST give its id, its path, and its entry, or `null` when no live item matches. It MUST keep the row as a tombstone only until a pass removes its staged files and records. The source MUST stay. `listTombstones` MUST give at most `limit` tombstones of the source after the cursor `(removed_at, id)`, oldest remove first, in one statement on `idx_source_items_tombstones`. `deleteTombstones` MUST delete a page of tombstones in one statement, with the ids in `json_each`, only while the profile of their source is pending. Thus a pass deletes a page after it deleted the records of its entries and after `markProfilePending`. A read-then-write transaction MUST be `IMMEDIATE`.

#### Scenario: The first add makes the source

- **GIVEN** project `p1` with no source
- **WHEN** `addItems(p1, ["/a/x/counts.csv"])` runs (file)
- **THEN** `p1` has one source of the kind `local`, with one item `/a/x/counts.csv` and the entry `x/counts.csv`

#### Scenario: Files of one folder share one mount folder

- **GIVEN** project `p1` with no source
- **WHEN** `addItems(p1, ["/a/study/f1.csv", "/a/study/f2.csv"])` runs (files), and later `addItems(p1, ["/a/study/f3.csv"])` runs
- **THEN** the entries are `study/f1.csv`, `study/f2.csv`, and `study/f3.csv`, and the source stays one row

#### Scenario: Two folders with the same name get a short suffix

- **GIVEN** the source of `p1` with the folder item `/a/Data` and the entry `Data`
- **WHEN** `addItems(p1, ["/b/data"])` runs (folder)
- **THEN** the new item has the entry `data-<8hex>`, and `/a/Data` keeps `Data`

#### Scenario: A folder item and file items of that folder do not overlap

- **GIVEN** the source of `p1` with the folder item `/a/raw` (entry `raw`)
- **WHEN** `addItems(p1, ["/a/raw/counts.csv"])` runs (file)
- **THEN** the file item gets `raw-<8hex>/counts.csv`, and no entry is under `raw`

#### Scenario: Two file folders with the same name from different places get a short suffix

- **GIVEN** project `p1` with no source
- **WHEN** `addItems(p1, ["/a/x/counts.csv", "/b/x/counts.csv"])` runs (files)
- **THEN** the items have the entries `x/counts.csv` and `x-<8hex>/counts.csv`, in the order of the request

#### Scenario: A long folder name with a suffix stays within 255 bytes

- **GIVEN** two folders whose base names are 255 UTF-8 bytes with multi-byte characters and the same fold
- **WHEN** both folders are added
- **THEN** the second entry cuts the base name at a UTF-8 boundary to fit `-<8hex>` within 255 bytes

#### Scenario: A re-add after a remove makes a new item

- **GIVEN** the source `s1` of `p1` with the folder item `i1` at `/a/x` with the entry `x`, which `removeItem` made a tombstone
- **WHEN** `addItems(p1, ["/a/x"])` runs
- **THEN** a new live item with a new id and a suffixed entry `x-<8hex>` exists, and the tombstone `i1` stays with the entry `x`

#### Scenario: A repeated add keeps the id and the entry, and writes the kind

- **GIVEN** the source of `p1` with the item `i1` at `/a/x` that has `is_dir` 0, the entry `a/x`, and `created_at` `T`, and a folder now at `/a/x`
- **WHEN** `addItems(p1, ["/a/x"])` runs later with the kind folder and a new minted id
- **THEN** the item keeps the id `i1`, the entry `a/x`, and `created_at` `T`, and has `is_dir` 1

#### Scenario: A failed add writes nothing

- **GIVEN** no project row `p9`
- **WHEN** `addItems(p9, ["/data/new"])` runs
- **THEN** it gives a `constraint_violation` of kind `foreign_key`, and no source and no item exists for `p9`

#### Scenario: The count of statements is fixed

- **GIVEN** the source of `p1` with 1,000 items
- **WHEN** `addItems(p1, refs)` runs with 1 ref, and then with 64 refs whose base names clash
- **THEN** each run sends three statements in its transaction

#### Scenario: A remove keeps a tombstone

- **GIVEN** the source `s1` of `p1` with the one item `i1` at `/a/x`, and project `p2`
- **WHEN** `removeItem(p2, i1, T)` runs, then `removeItem(p1, i1, T)`, then `removeItem(p1, i1, T)` again
- **THEN** the first gives `null`, the second gives `i1`, `/a/x`, and the entry `x`, the third gives `null`, and `i1` stays with `removed_at` `T`
- **AND** `listItems` gives no item, and `listTombstones(s1, (0, ''), 1000)` gives `i1`

#### Scenario: A tombstone goes only after the mark

- **GIVEN** the tombstone `i1` of source `s1`, whose row of `source_states` has no pending mark
- **WHEN** `deleteTombstones([i1])` runs, then `markProfilePending(s1)`, then `deleteTombstones([i1])` again
- **THEN** the first deletes no row, and the second deletes `i1` and its state row

#### Scenario: The tombstones come in pages

- **GIVEN** source `s1` with 2,500 tombstones
- **WHEN** a pass reads `listTombstones(s1, cursor, 1000)` from the cursor `(0, '')`, and gives the last row of each page as the next cursor
- **THEN** it reads 3 pages and then an empty page, with each tombstone once, the oldest remove first
- **AND** `EXPLAIN QUERY PLAN` of the statement searches `idx_source_items_tombstones` and has no `USE TEMP B-TREE`

### Requirement: The view reads the staged sources of a project

The DB layer MUST give `listViewSources(projectId)`: each source of the project that has a `source_states` row with `blocked = 0` and holds no tombstone (`source_items.removed_at IS NOT NULL`), in the order of the source id, in one statement on `uq_sources_project_kind` and `idx_source_items_tombstones`. It MUST give `getViewSource(sourceId)`: the source when it has such a row with `blocked = 0` and holds no tombstone, else `null`. Neither function MUST read the file system. The name of each source MUST come from its kind: `Local files` for `local`.

#### Scenario: A source with no pass is not in the view

- **GIVEN** project `p1` with source `s1` that has no `source_states` row
- **WHEN** `listViewSources(p1)` runs
- **THEN** it gives no source, and `getViewSource(s1)` gives `null`

#### Scenario: A source that holds a tombstone or is blocked is not in the view

- **GIVEN** project `p1` with source `s1` that has a `source_states` row and either a tombstone item or `blocked = 1`
- **WHEN** `listViewSources(p1)` and `getViewSource(s1)` run
- **THEN** `listViewSources(p1)` gives no source, `getViewSource(s1)` gives `null`, and after the tombstone is deleted and `writeSourceState` clears `blocked = 0` both return `s1` again

#### Scenario: The view names the Local files source

- **GIVEN** project `p1` with source `s1` of the kind `local` and a `source_states` row, and project `p2` with its own source
- **WHEN** `listViewSources(p1)` runs
- **THEN** it gives `s1` only, with the name `Local files`

### Requirement: The folders of a project

`listAnchorPathsOfProject(projectId)` MUST give the distinct `cached_path` of the anchors of the analyses of the project, in one statement. An analysis whose anchor row is gone MUST give no path.

#### Scenario: The folders of a project

- **GIVEN** project `p1` with three analyses in the anchors at `/a` and `/b`
- **WHEN** `listAnchorPathsOfProject(p1)` runs
- **THEN** it gives `/a` and `/b`, once each

### Requirement: The siblings of an analysis leave out a marked analysis

The DB layer MUST give `listProjectSiblings(projectId, analysisId, limit)`: at most `limit` other analyses of the project with the cached path of their anchor, newest first by `last_activity_at` and then by `id`, in one statement on `idx_analyses_project_activity` with no temporary B-tree. It MUST leave out each analysis that `legacy_input_moves` holds, and each analysis whose anchor row is gone. It MUST give `listAskedSiblings(projectId, analysisId, ids)`: the analyses among `ids` that the same statement with no limit gives, in one statement that searches the primary key of `analyses` for each id and reads no range of the project. It MUST give `listMarkedAnalysisIds(projectId, limit)`: at most `limit` ids of the analyses of the project that `legacy_input_moves` holds, whatever their anchor row. It MUST give `listUnmarkedSiblingIds(projectId, analysisId, limit)`: the ids of `listProjectSiblings` in its order, at most `limit`.

#### Scenario: A marked sibling is left out

- **GIVEN** project `p1` with analyses `a1`, `a2`, and `a3`, and a mark for `a2` only
- **WHEN** `listProjectSiblings(p1, a1, 50)` runs
- **THEN** it gives `a3` only

#### Scenario: An asked id of another project is left out

- **GIVEN** project `p1` with analyses `a1` and `a2`, and analysis `b1` of project `p2`
- **WHEN** `listAskedSiblings(p1, a1, [a2, b1, a1])` runs
- **THEN** it gives `a2` only

#### Scenario: The plan has no sort

- **WHEN** `EXPLAIN QUERY PLAN` runs on the statement of `listProjectSiblings`
- **THEN** the plan uses `idx_analyses_project_activity` and has no `USE TEMP B-TREE`

### Requirement: The reads of the legacy move

The DB layer MUST give `listLegacyInputMoves(afterAnalysisId, limit)`: the marks after the given analysis id, in the order of the analysis id, at most `limit`, each with the slug and the anchor id of its analysis and the cached path of that anchor, in one statement on the primary key of `legacy_input_moves`. It MUST give `listLegacyInputMovesOfProject(projectId)` with the same fields for the marks of one project, in one statement. Each MUST leave out a mark whose anchor row is gone. It MUST give `getAnalysisPlace(analysisId)`: the current folder of one analysis, as the same fields and `isMarked`, whether `legacy_input_moves` holds it, or `null` when the analysis row or its anchor row is gone, in one statement that searches `analyses`, `anchors`, and `legacy_input_moves` by their keys and reads no range. It MUST give `deleteLegacyInputMove(move)`: one statement that deletes the mark of the analysis of `move` only while `analyses`, joined to `anchors`, still names the slug and the anchor path of `move` for that analysis, and that searches each table by its key. It gives the count of the deleted rows, thus 0 when the folder changed, when the anchor row is gone, or when there is no mark.

#### Scenario: The marks in pages

- **GIVEN** the marks of the analyses `a1`, `a2`, and `a3`, in the order of their ids
- **WHEN** `listLegacyInputMoves("", 2)` runs, then `listLegacyInputMoves(a2, 2)`, then `listLegacyInputMoves(a3, 2)`
- **THEN** the pages give `a1` and `a2`, then `a3`, then no row

#### Scenario: The marks of one project

- **GIVEN** project `p1` with the marked analysis `a1` and the analysis `a2` with no mark, and project `p2` with the marked analysis `a3`
- **WHEN** `listLegacyInputMovesOfProject(p1)` runs
- **THEN** it gives `a1` only, with its slug, its anchor id, and the cached path of its anchor

#### Scenario: The place of one analysis

- **GIVEN** the marked analysis `a1`, the analysis `a2` with no mark, and the marked analysis `a3` whose anchor row is gone
- **WHEN** `getAnalysisPlace` runs for `a1`, `a2`, `a3`, and an id that no analysis has
- **THEN** `a1` and `a2` give their slug, their anchor id, and the cached path of their anchor, with `isMarked` true for `a1` and false for `a2`, and `a3` and the unknown id give `null`

#### Scenario: The folder changes before the delete of a mark

- **GIVEN** the read of the legacy move of the marked analysis `a1`, and a change of the cached path of its anchor after that read
- **WHEN** `deleteLegacyInputMove` runs with that move
- **THEN** it gives 0, and the mark of `a1` stays

### Requirement: Usage totals for a set of scope ids

The DB layer MUST give `listUsageTotalsByScope(scopeKind, ids)`, one statement on `idx_llm_usage_scope` with a total for each id, also 0 calls for an id with no row. It MUST replace `listUsageTotalsByAnalysis`, and the callers of the analysis totals MUST pass the kind `analysis`.

#### Scenario: Totals of the sources of a page

- **GIVEN** usage rows of the scope `source` for `s1`, and of the scope `analysis` for an analysis with the id `s1`
- **WHEN** `listUsageTotalsByScope("source", [s1, s2])` runs
- **THEN** it gives the totals of the `source` rows for `s1`, and 0 calls for `s2`

### Requirement: A refused project delete maps to a typed error

`deleteProject` MUST delete the sources of the project and then the project in one transaction, with no read before the write. It MUST give the ids of the deleted sources. The items, the state rows, and the reports MUST go by the cascade. A foreign-key refusal of the delete MUST map to the error `project_not_empty`, and MUST roll back the delete of the sources. `constraintOf` MUST map `SQLITE_CONSTRAINT_TRIGGER` with the message `analyses.project_id must not be NULL` to `project_required`, and each other trigger refusal to `mutation_failed`.

#### Scenario: A project with an analysis

- **GIVEN** project `p1` with one analysis, and its source `s1` with an item
- **WHEN** `deleteProject(p1)` runs
- **THEN** it gives `project_not_empty`, and the project, `s1`, and its item stay

#### Scenario: An empty project goes with its source

- **GIVEN** project `p1` with no analysis, and its source `s1` with an item and a `production` state
- **WHEN** `deleteProject(p1)` runs
- **THEN** it gives the id `s1`, and no row of `p1` or of `s1` stays

### Requirement: A relocate moves the items, and a heal does not

`updateAnchorCachedPath(id, from, to)` MUST write only the anchor row, and only while its `cached_path` is `from`. It gives the count of the changed rows. `relocateAnchors(relocations, fromPrefix, toPrefix)` MUST, in one `IMMEDIATE` transaction, write the anchor rows and rewrite the path of each live item at or under the old prefix on true path boundaries, with the separator of the form of the prefix (`/` or `\`). When a moved item can keep its mount (a whole parent folder moves keeping its folder name and no other parent folder shares its mount, or a folder item keeps its name and it is free), its id and entry MUST stay. When a relocate changes an item's parent folder or splits a parent folder so a mount would otherwise hold two distinct parents, it MUST tombstone the old row (keeping its old entry) and insert a new live row under the mount of the new parent folder in the same transaction (`trg_source_items_entry_update` stays intact). Before its transaction, with no write, it MUST refuse on the ok channel:

- a root as the old or the new prefix (`/`, a drive root `X:\`, or a UNC share root `\\server\share`), with `{ type: "root_prefix" }`
- each other prefix that is not canonical in its form, with `{ type: "non_canonical_prefix", prefix }`
- two prefixes of two forms, with `{ type: "mixed_prefix_forms" }`

It MUST first move these items to a temporary prefix in the form of the old prefix: `/.inflexa-relocate-{UUIDv7}` for a POSIX prefix, and `{root}.inflexa-relocate-{UUIDv7}` under the root of a win32 prefix. Then it MUST make a tombstone, at its target path, of each moved item whose target path is a live item of the same source that did not move, and give its id, its source id, and its entry in `merged`. Then it MUST rewrite surviving items (updating paths in place when the mount stays, or tombstoning and inserting replacements when the mount changes). An item of another source at the target path MUST stay apart. It MUST queue no cleanup: the pass of each channel revokes the tombstones.

#### Scenario: A heal moves no item

- **GIVEN** the item `/data/trial/counts`, and an anchor at `/data/trial`
- **WHEN** `updateAnchorCachedPath(anchor, "/data/trial-v1")` runs
- **THEN** the item keeps the path `/data/trial/counts`

#### Scenario: A whole-folder relocate keeping its folder name keeps the entry

- **GIVEN** the file item `/data/trial/counts` with the entry `trial/counts`
- **WHEN** `relocateAnchors` moves the prefix `/data/trial` to `/archive/trial`
- **THEN** the item has the path `/archive/trial/counts`, the same id, and the entry `trial/counts`

#### Scenario: A partial relocate moves an item to the mount of its new parent

- **GIVEN** `/a/study/f1.csv` (`study/f1.csv`) and `/a/study/f2.csv` (`study/f2.csv`) in source `s1`
- **WHEN** `relocateAnchors` moves `/a/study/f1.csv` to `/b/other/f1.csv`
- **THEN** the old row of `f1.csv` becomes a tombstone with `study/f1.csv`, a new live row `/b/other/f1.csv` gets `other/f1.csv`, and `/a/study/f2.csv` keeps `study/f2.csv`

#### Scenario: A relocate onto an item of the same source makes a tombstone

- **GIVEN** the items `/a/b/x` (entry `x`) and `/a/c/x` (entry `c/x`) of source `s1`, and the anchor at `/a/b`
- **WHEN** `relocateAnchors` moves the anchor and the prefix `/a/b` to `/a/c`
- **THEN** one live item `/a/c/x` with the entry `c/x` stays in `s1`, the moved item is a tombstone at `/a/c/x` with the entry `x`, the function gives its id, `s1`, and the entry `x`, and it queues no cleanup

#### Scenario: An item of another source does not merge

- **GIVEN** the item `/a/b/x` of source `s1`, and the item `/a/c/x` of source `s2`
- **WHEN** `relocateAnchors` moves the prefix `/a/b` to `/a/c`
- **THEN** `s1` and `s2` each hold an item `/a/c/x`, with their entries

#### Scenario: A relocate respects the path boundary

- **GIVEN** the items `/a/b/x` and `/a/bc/y`
- **WHEN** `relocateAnchors` moves the prefix `/a/b` to `/a/c`
- **THEN** `/a/b/x` becomes `/a/c/x`, and `/a/bc/y` stays as it is

#### Scenario: A relocate of a win32 prefix respects the path boundary

- **GIVEN** the items `C:\a\b\x`, `C:\a\bc\y`, and `C:\a\b]z`
- **WHEN** `relocateAnchors` moves the prefix `C:\a\b` to `D:\c`
- **THEN** `C:\a\b\x` becomes `D:\c\x`, and `C:\a\bc\y` and `C:\a\b]z` stay as they are

#### Scenario: A win32 relocate strands no item

- **GIVEN** the items `C:\a\b\x`, `C:\a\b\b\x`, and `C:\a\x` of one source
- **WHEN** `relocateAnchors` moves the prefix `C:\a\b` to `C:\a`
- **THEN** the moved row of `C:\a\b\x` is a tombstone, `C:\a\x` keeps its entry, `C:\a\b\b\x` becomes `C:\a\b\x`, and no path starts with `C:\.inflexa-relocate-`

#### Scenario: A relocate to the parent folder

- **GIVEN** the items `/a/b/x`, `/a/b/b/x`, and `/a/x` of one source
- **WHEN** `relocateAnchors` moves the prefix `/a/b` to `/a`
- **THEN** the moved row of `/a/b/x` is a tombstone, `/a/x` keeps its entry, and the item that was `/a/b/b/x` keeps its entry at the path `/a/b/x`

#### Scenario: A relocate into a subfolder

- **GIVEN** the items `/a/x` and `/a/b/x` of one source
- **WHEN** `relocateAnchors` moves the prefix `/a` to `/a/b`
- **THEN** the two items keep their entries at `/a/b/x` and `/a/b/b/x`, and no item becomes a tombstone

#### Scenario: A relocate refuses the root

- **GIVEN** the items `/data/x` and `C:\data\x`
- **WHEN** `relocateAnchors` runs with the prefix `/` to `/data`, with the prefix `/data` to `/`, with the prefix `C:\` to `D:\x`, and with the prefix `\\srv\share` to `D:\x`
- **THEN** each gives `{ type: "root_prefix" }`, and no anchor row and no item changes

#### Scenario: A relocate refuses a prefix that is not canonical

- **GIVEN** the item `/data/x`
- **WHEN** `relocateAnchors` runs with the prefix `/data/` to `/archive`, and with the prefix `/data` to `/archive/`
- **THEN** each gives `{ type: "non_canonical_prefix" }` with the refused prefix, and no anchor row and no item changes

#### Scenario: A relocate refuses two forms

- **GIVEN** the item `/data/x`
- **WHEN** `relocateAnchors` runs with the prefix `/data` to `D:\data`
- **THEN** it gives `{ type: "mixed_prefix_forms" }`, and no anchor row and no item changes

### Requirement: Bulk helpers for the prune

`listAnchorHomes(anchorIds)` MUST give the recorded path and the analyses of each anchor in one statement. `deletePrunedAnchors(anchors)` MUST delete each anchor that still has its path and holds no analysis, in one statement. The prune MUST delete each analysis with `deleteAnalysis` before it. The system MUST NOT give a delete of all analyses of an anchor, because an anchor can hold an analysis that the prune did not read. The system MUST NOT keep a count query for each project or for each anchor. The paged project read gives the count of each project in its own statement.

#### Scenario: A prune deletes the analyses of a dead anchor

- **GIVEN** a dead anchor that homes two analyses
- **WHEN** the prune deletes the two analyses, and then `deletePrunedAnchors` runs with the anchor
- **THEN** the analyses and the anchor are gone, and no source and no item changes

### Requirement: The state of a source has its reads and its writes

`getSourceState(sourceId)`, `markProfilePending(sourceId)`, `markSourceBlocked(sourceId)`, `writeSourceState(sourceId, state)`, and `clearProfilePending(sourceId)` MUST read and write the `source_states`, `source_reports`, and `source_item_states` rows of the database of the server. No function MUST take a channel, because the dev build has its own `agent.dev.db`. `getSourceState` MUST give the state, the report, and `blocked` in one statement, and `null` when the source has no state row. `getSourceReport(sourceId)` MUST give the whole report, or `null`, for the detail of one source. `markProfilePending` MUST be one upsert that sets the pending mark, and `markSourceBlocked` MUST be one upsert that sets `blocked = 1` without changing `profile_pending`. `writeSourceState` MUST write in one transaction an upsert of the state row that writes the staged bytes and `blocked` (clearing `blocked = 0` when omitted or `false`, and preserving `blocked = 1` when `true`), an upsert of the report row, and the outcome of each live item of the pass into `source_item_states`: its state, its rule, its reason, and its counts of staged files, staged bytes, skipped files, and refused files. It MUST write the items in chunks of at most 1000, one upsert statement for each chunk, and MUST write no row whose outcome did not change. It MUST drop the outcome of an item that is gone or a tombstone, with no error. It MUST leave the pending mark as it is. Each of the two functions MUST make the state row when the source has none, and MUST give 0 changes and write no row when the source row is gone.

#### Scenario: The last write of a pass keeps a pending profile

- **GIVEN** source `s1` with a pending profile in its state row
- **WHEN** `writeSourceState(s1, state)` runs
- **THEN** the row keeps its pending profile, and takes the staged bytes and the report of `state`

#### Scenario: A state write for a deleted source

- **GIVEN** no source row `s9`
- **WHEN** `markProfilePending` and `writeSourceState` run for `s9`
- **THEN** each gives 0 changes, and no row exists

#### Scenario: The detail of one source reads the whole report

- **GIVEN** source `s1` with a report that holds its counts and 100 skipped paths, and source `s2` with no report
- **WHEN** `getSourceReport(s1)` and `getSourceReport(s2)` run
- **THEN** the first gives the whole report, with the 100 paths, and the second gives `null`

#### Scenario: A pass writes the outcome of each item

- **GIVEN** source `s1` with the items `i1`, `i2`, and `i3`, where a remove made `i3` a tombstone during the pass
- **WHEN** `writeSourceState(s1, state)` runs with `i1` staged (3 files, 90 bytes, 1 skipped), `i2` refused with a rule, and `i3` staged
- **THEN** `source_item_states` holds `i1` with its counts and `i2` with its rule, holds no new row of `i3`, and the function succeeds

#### Scenario: An unchanged pass writes no item row

- **GIVEN** source `s1` whose 2,000 item rows hold the outcome of the last pass
- **WHEN** `writeSourceState` runs again with the same outcomes
- **THEN** it sends two upserts of the items, and changes no row of `source_item_states`

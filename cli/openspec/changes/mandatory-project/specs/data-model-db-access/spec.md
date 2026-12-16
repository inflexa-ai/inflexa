## ADDED Requirements

### Requirement: Source read and write functions

The DB layer MUST give `getProjectOfAnchor`, `getSource`, `attachSources`, `detachSource`, `deleteSourcesWithNoProject`, and `listSourceIds`. `attachSources` MUST write the sources and links in one `IMMEDIATE` transaction with a fixed count of statements, whatever the count of paths, and an existing path MUST keep its id. A new link MUST get the time of the attach as `attached_at`, and an existing link MUST keep its `attached_at`. An attach MUST write the kind of each path at that attach into `is_dir`, also for a path that is a source already. No other function MUST write `is_dir`. `detachSource` MUST delete the link and, in the same transaction, the source when no link remains, with the guard in the statement, and MUST return the id of a deleted source. `deleteSourcesWithNoProject` MUST delete each source with no link in one statement with the same guard, and MUST return the ids of the deleted sources. A read-then-write transaction MUST be `IMMEDIATE`.

#### Scenario: The last detach deletes the row

- **GIVEN** source `s1` with one link to project `p1`
- **WHEN** `detachSource(p1, s1)` runs
- **THEN** the link and the row of `s1` are gone, and the function returns `s1`

#### Scenario: A shared source stays

- **GIVEN** source `s1` with links to `p1` and `p2`
- **WHEN** `detachSource(p1, s1)` runs
- **THEN** the link to `p2` and the row of `s1` stay, and the function returns no id

#### Scenario: A failed attach writes nothing

- **GIVEN** no project row `p9`
- **WHEN** `attachSources(p9, ["/data/new"])` runs
- **THEN** it gives a `constraint_violation` of kind `foreign_key`, and no source `/data/new` exists

#### Scenario: A repeated attach keeps the attach time

- **GIVEN** source `s1` with a link to `p1` from the time `T`
- **WHEN** `attachSources(p1, [path of s1])` runs later
- **THEN** the link keeps `attached_at` `T`, and `s1` keeps its id

#### Scenario: A new attach writes the kind of the path

- **GIVEN** source `s1` with `is_dir` 0, a link to `p1`, and a folder now at its path
- **WHEN** `attachSources(p1, [path of s1])` runs with the kind folder
- **THEN** `s1` keeps its id and has `is_dir` 1

### Requirement: An attach holds a project at 64 sources or less

The body of `attachSources` MUST read in one statement, inside the `IMMEDIATE` transaction of its caller and before its writes, the count of the links of the project (`current`) and the count of the distinct paths of the request that the project does not hold (`requested`). `insertAnalysis` with source paths MUST call that body inside its own transaction, and MUST hold no second copy of its statements. When `requested` is above 0 and `current + requested` is above 64, the function MUST write nothing and MUST give `{ type: "too_many_sources", current, requested }` on the ok channel. A path that the project holds MUST NOT count. A project above 64 links MUST accept an attach of the paths that it holds.

#### Scenario: The 65th source is refused

- **GIVEN** project `p1` with 60 links
- **WHEN** `attachSources(p1, paths)` runs with 6 paths, one of them a source of `p1`
- **THEN** it gives `{ type: "too_many_sources", current: 60, requested: 5 }`, and no source and no link of the request is new

#### Scenario: A source that the project holds does not count

- **GIVEN** project `p1` with 64 links
- **WHEN** `attachSources(p1, paths)` runs with one path of a source of `p1`, given two times
- **THEN** it gives ok, and `p1` keeps 64 links

#### Scenario: A project of 70 links accepts an attach of a path that it holds

- **GIVEN** project `p1` with 70 links, which the migration made
- **WHEN** `attachSources(p1, [path of a source of p1])` runs
- **THEN** it gives ok with `current` 70 and `requested` 0, and `p1` keeps 70 links

### Requirement: The state of a source is read and written for one channel

`getSourceState(sourceId, channel)`, `markProfilePending(sourceId, channel)`, `writeSourceState(sourceId, channel, state)`, `writeSourceRefused(sourceId, channel, rule)`, `clearProfilePending(sourceId, channel)`, and `listPendingProfiles(channel)` MUST touch the `source_states` and `source_reports` rows of that channel only. `getSourceState` MUST give the state and the report in one statement, and `null` when the channel has no row of the source. `getSourceReport(sourceId, channel)` MUST give the whole report of the channel, or `null`, for the detail of one source. `markProfilePending` MUST be one upsert that sets the pending mark and clears `refused_rule`. `writeSourceState` MUST write in one transaction an upsert of the state row that writes the staged bytes and clears `refused_rule`, then an upsert of the report row, and MUST leave the pending mark as it is. `writeSourceRefused` MUST be one upsert that writes the rule, clears the pending mark, and keeps the staged bytes and the report. Each of the three functions MUST make the state row when the channel has none, and MUST give 0 changes and write no row when the source row is gone. `listPendingProfiles` MUST read the partial index `idx_source_states_pending`, thus its cost follows the count of the marks, not the count of the sources.

#### Scenario: A pending profile belongs to one channel

- **GIVEN** source `s1` with a pending profile in its `production` row
- **WHEN** `listPendingProfiles("development")` runs
- **THEN** it gives no id, and `listPendingProfiles("production")` gives `s1`

#### Scenario: The last write of a pass keeps a pending profile

- **GIVEN** source `s1` with a pending profile in its `production` row
- **WHEN** `writeSourceState(s1, "production", state)` runs
- **THEN** the row keeps its pending profile, and takes the staged bytes and the report of `state`

#### Scenario: A refused pass clears the mark

- **GIVEN** source `s1` with a pending profile and 42 staged bytes in its `production` row
- **WHEN** `writeSourceRefused(s1, "production", rule)` runs
- **THEN** the row has the rule, no pending profile, and 42 staged bytes, and `listPendingProfiles("production")` gives no `s1`

#### Scenario: A pass after a refusal clears the rule

- **GIVEN** source `s1` whose `production` row has a rule
- **WHEN** `markProfilePending(s1, "production")` runs
- **THEN** the row has no rule and a pending profile

#### Scenario: A state write for a deleted source

- **GIVEN** no source row `s9`
- **WHEN** `markProfilePending`, `writeSourceState`, and `writeSourceRefused` run for `s9` and `"production"`
- **THEN** each gives 0 changes, and no row exists

#### Scenario: The detail of one source reads the whole report

- **GIVEN** source `s1` with a `production` report that holds its counts and 100 skipped paths, and no `development` report
- **WHEN** `getSourceReport(s1, "production")` and `getSourceReport(s1, "development")` run
- **THEN** the first gives the whole report, with the 100 paths, and the second gives `null`

#### Scenario: The read of the pending marks uses the partial index

- **WHEN** `EXPLAIN QUERY PLAN` runs on the statement of `listPendingProfiles`
- **THEN** the plan searches `idx_source_states_pending`, and has no scan of `source_states`

### Requirement: The view reads the mounted sources of a project

The DB layer MUST give `listViewSources(projectId, channel)`: the sources of the project that have a `source_states` row of the channel with no `refused_rule`, newest first by `attached_at` and then by the source id, each of them with no limit, in one statement on the primary key of `project_sources`, because the read tools of the harness resolve each source of the view. It MUST give `getViewSource(sourceId, channel)`: the source when it has such a row, else `null`. Neither function MUST read the file system.

#### Scenario: A source with no pass and a refused source are not in the view

- **GIVEN** project `p1` with source `s1` that has a `production` row, `s2` with no `production` row, and `s3` whose `production` row has a rule
- **WHEN** `listViewSources(p1, "production")` runs
- **THEN** it gives `s1` only, and `getViewSource(s3, "production")` gives `null`

#### Scenario: The newest attach first

- **GIVEN** project `p1` with 70 sources, each with a `production` row and a different `attached_at`
- **WHEN** `listViewSources(p1, "production")` runs
- **THEN** it gives the 70 sources, the greatest `attached_at` first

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

The DB layer MUST give `listLegacyInputMoves(afterAnalysisId, limit)`: the marks after the given analysis id, in the order of the analysis id, at most `limit`, each with the slug and the anchor id of its analysis and the cached path of that anchor, in one statement on the primary key of `legacy_input_moves`. It MUST give `listLegacyInputMovesOfProject(projectId)` with the same fields for the marks of one project, in one statement. Both MUST leave out a mark whose anchor row is gone. It MUST give `deleteLegacyInputMove(analysisId)`.

#### Scenario: The marks in pages

- **GIVEN** the marks of the analyses `a1`, `a2`, and `a3`, in the order of their ids
- **WHEN** `listLegacyInputMoves("", 2)` runs, then `listLegacyInputMoves(a2, 2)`, then `listLegacyInputMoves(a3, 2)`
- **THEN** the pages give `a1` and `a2`, then `a3`, then no row

#### Scenario: The marks of one project

- **GIVEN** project `p1` with the marked analysis `a1` and the analysis `a2` with no mark, and project `p2` with the marked analysis `a3`
- **WHEN** `listLegacyInputMovesOfProject(p1)` runs
- **THEN** it gives `a1` only, with its slug, its anchor id, and the cached path of its anchor

### Requirement: Usage totals for a set of scope ids

The DB layer MUST give `listUsageTotalsByScope(scopeKind, ids)`, one statement on `idx_llm_usage_scope` with a total for each id, also 0 calls for an id with no row. It MUST replace `listUsageTotalsByAnalysis`, and the callers of the analysis totals MUST pass the kind `analysis`.

#### Scenario: Totals of the sources of a page

- **GIVEN** usage rows of the scope `source` for `s1`, and of the scope `analysis` for an analysis with the id `s1`
- **WHEN** `listUsageTotalsByScope("source", [s1, s2])` runs
- **THEN** it gives the totals of the `source` rows for `s1`, and 0 calls for `s2`

### Requirement: A refused project delete maps to a typed error

`deleteProject` MUST delete the links of the project, the project, and the sources that lose their last link in one transaction, with one statement for the orphan sources and no read before the write. A foreign-key refusal of the delete MUST map to the error `project_not_empty`. `constraintOf` MUST map `SQLITE_CONSTRAINT_TRIGGER` with the message `analyses.project_id must not be NULL` to `project_required`, and each other trigger refusal to `mutation_failed`.

#### Scenario: A project with an analysis

- **GIVEN** project `p1` with one analysis
- **WHEN** `deleteProject(p1)` runs
- **THEN** it gives `project_not_empty`, and the project and its links stay

### Requirement: A relocate moves the sources, and a heal does not

`updateAnchorCachedPath(id, path)` MUST write only the anchor row. `relocateAnchors(relocations, fromPrefix, toPrefix)` MUST, in one `IMMEDIATE` transaction with a fixed count of statements, write the anchor rows and rewrite the path of each source at or under the old prefix on true path boundaries, with the separator of the form of the prefix (`/` or `\`). It MUST refuse a root as the old or the new prefix before its transaction, with the ok value `{ type: "root_prefix" }`, and write nothing: `/`, a drive root `X:\`, and a UNC share root `\\server\share`. It MUST refuse each other prefix that is not in a canonical form of `sources.path` before its transaction, with the ok value `{ type: "non_canonical_prefix", prefix }`, and write nothing. It MUST first move these sources to the temporary prefix `/.inflexa-relocate-{UUIDv7}`. Then it MUST merge each moved source whose target path is a source that did not move: copy its links to that source, keep the earlier `attached_at` for a project that held both, and delete its row, with its links and its `source_states` rows by the cascade. Then it MUST rewrite the temporary prefix to the new prefix. It MUST queue no cleanup. The start sweep removes the leftovers of each deleted row.

#### Scenario: A heal moves no source

- **GIVEN** the source `/data/trial/counts`, and an anchor at `/data/trial`
- **WHEN** `updateAnchorCachedPath(anchor, "/data/trial-v1")` runs
- **THEN** the source keeps the path `/data/trial/counts`

#### Scenario: A relocate onto an existing source merges

- **GIVEN** the source `/a/b/x` of project `p1`, the source `/a/c/x` of project `p2`, and the anchor at `/a/b`
- **WHEN** `relocateAnchors` moves the anchor and the prefix `/a/b` to `/a/c`
- **THEN** one source `/a/c/x` exists with links to `p1` and `p2`, the row and the `source_states` rows of the other source are gone, and the function queues no cleanup

#### Scenario: A relocate respects the path boundary

- **GIVEN** the sources `/a/b/x` and `/a/bc/y`
- **WHEN** `relocateAnchors` moves the prefix `/a/b` to `/a/c`
- **THEN** `/a/b/x` becomes `/a/c/x`, and `/a/bc/y` stays as it is

#### Scenario: A relocate of a win32 prefix respects the path boundary

- **GIVEN** the sources `C:\a\b\x`, `C:\a\bc\y`, and `C:\a\b]z`
- **WHEN** `relocateAnchors` moves the prefix `C:\a\b` to `D:\c`
- **THEN** `C:\a\b\x` becomes `D:\c\x`, and `C:\a\bc\y` and `C:\a\b]z` stay as they are

#### Scenario: A relocate to the parent folder

- **GIVEN** the sources `/a/b/x` and `/a/b/b/x` of project `p1`, and the source `/a/x` of project `p2`
- **WHEN** `relocateAnchors` moves the prefix `/a/b` to `/a`
- **THEN** `/a/x` has links to `p1` and `p2`, and the source that was `/a/b/b/x` keeps its id at the path `/a/b/x` with its link to `p1`

#### Scenario: A relocate into a subfolder

- **GIVEN** the source `/a/x` of project `p1`, and the source `/a/b/x` of project `p2`
- **WHEN** `relocateAnchors` moves the prefix `/a` to `/a/b`
- **THEN** the two sources keep their ids at `/a/b/x` and `/a/b/b/x`, and no source merges

#### Scenario: A merge keeps the earlier attach

- **GIVEN** project `p1` with a link to `/m/old/x` from the time 100 and to `/m/new/x` from the time 50
- **WHEN** `relocateAnchors` moves the prefix `/m/old` to `/m/new`
- **THEN** the link of `p1` to `/m/new/x` has `attached_at` 50

#### Scenario: A relocate refuses the root

- **GIVEN** the sources `/` and `/data/x`
- **WHEN** `relocateAnchors` runs with the prefix `/` to `/data`, with the prefix `/data` to `/`, with the prefix `C:\` to `D:\x`, and with the prefix `\\srv\share` to `D:\x`
- **THEN** each gives `{ type: "root_prefix" }`, and no anchor row and no source changes

#### Scenario: A relocate refuses a prefix that is not canonical

- **GIVEN** the sources `/data` and `/data/x`
- **WHEN** `relocateAnchors` runs with the prefix `/data/` to `/archive`, and with the prefix `/data` to `/archive/`
- **THEN** each gives `{ type: "non_canonical_prefix" }` with the refused prefix, and no anchor row and no source changes

### Requirement: Bulk helpers for the prune

The system MUST give `deleteAnalysesForAnchor(anchorId)`, which `prune` uses. It MUST return the count of the deleted rows. The system MUST NOT keep a count query for each project or for each anchor. The paged project read gives the count of each project in its own statement. The prune lists the analyses of the dead anchors in one read.

#### Scenario: A prune deletes the analyses of a dead anchor

- **GIVEN** a dead anchor that homes two analyses
- **WHEN** `deleteAnalysesForAnchor(anchorId)` runs
- **THEN** it returns 2, and no source changes

## MODIFIED Requirements

### Requirement: Entity insert functions do not mint ids

`insertAnchor` and `insertAnalysis` SHALL persist the fully-formed entity passed by the caller and return it, minting no ids in this layer (the caller mints inline with `randomUUIDv7()`). The caller SHALL also mint the id of the folder project that `insertAnalysis` can make, and the id of each new source that `attachSources` can insert.

#### Scenario: Insert persists the caller-supplied id

- **WHEN** `insertAnalysis(analysis)` is called
- **THEN** the row's id equals `analysis.id` (no new id is generated in this layer)


### Requirement: Analysis read and write functions

The system MUST give `listAnalyses()`, `listAnalysesByAnchor(anchorId)`, `listAnalysesByProject(projectId)`, `getAnalysis(id)`, `insertAnalysis(analysis)`, `renameAnalysis(id, name)`, `updateAnalysisProject(id, projectId)`, `recordAnalysisActivity(id, atMs)`, and `deleteAnalysis(id)`, all returning `Result<…, DbError>`. `projectId` MUST be a string in `insertAnalysis` and `updateAnalysisProject`. Each of the two MUST run in one `IMMEDIATE` transaction that reads the row of the named project before it writes, and MUST give `null` on the ok channel when that row is gone. `insertAnalysis` with source paths MUST call the body of `attachSources` inside its own transaction (requirement "An attach holds a project at 64 sources or less"), and on a refusal of the cap MUST roll back, thus write no project, no analysis, and no source. A foreign-key refusal that remains (the anchor) MUST stay a `constraint_violation` of kind `foreign_key`, and MUST NOT read as a missing project. The three list functions MUST order by `created_at` descending. There MUST be no `archiveAnalysis` (no archive feature). `getAnalysis` MUST match the exact id only, never a name or a slug, and MUST give `null` when no row has the id: the local server reads it for an id that a route path carries, where a name hit would be wrong. A reference that a person types still goes through the id-or-name resolver.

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

#### Scenario: A creation above the limit writes nothing

- **GIVEN** an anchor with no folder project
- **WHEN** `insertAnalysis` runs with no named project and 65 distinct source paths
- **THEN** it gives `{ type: "too_many_sources", current: 0, requested: 65 }` on the ok channel, and no project, no analysis, and no source is new

#### Scenario: An id lookup never matches a name

- **WHEN** `getAnalysis("trial")` runs and an analysis has the name `trial` but a different id
- **THEN** it returns `null`

#### Scenario: An activity record never lowers the time

- **GIVEN** an analysis whose `last_activity_at` is `T`
- **WHEN** `recordAnalysisActivity(id, T - 1000)` runs
- **THEN** `last_activity_at` stays `T`, and `updated_at` does not change

### Requirement: Paged reads serve the lists of the local server

The system MUST give one paged read for each list that the local server gives: `listAnalysisPage({ projectId, sort, limit, offset })`, `listProjectPage({ limit, offset })`, `listSourcesOfProject(projectId, channel, { limit, offset })`, and `listPins({ limit, offset })`, each returning one page and the count of all rows of the filter. `listAnalysisPage` MUST give each analysis with the cached path of its anchor and its `last_activity_at`. It MUST keep an analysis whose anchor row is gone, with a `null` path. `listProjectPage` MUST give each project with its analysis count in the same statement, never one count query for each project. The project page, and the analysis page with the sort `created`, MUST order newest first by `created_at`. The analysis page with the sort `activity` MUST order newest first by `last_activity_at`, through the index of that column. The pin page MUST order oldest first by `created_at`. Each order MUST break a tie with `id`, so two pages never overlap. `listSourcesOfProject` MUST order newest first by `attached_at` and then by the source id, MUST give each source with its `attached_at`, the `source_states` row, and the counts of the report of the channel (`json_extract(report, '$.counts')`), and no path of the report, and MUST keep a source with no row of the channel, with no state. It MUST sort and page the links of the project before it joins a source, a state, or a report, thus it reads the reports of the page only.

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

#### Scenario: A source page reads the state of one channel

- **GIVEN** project `p1` with sources `s1` and `s2`, a `production` row for `s1` only, and a `development` row for `s2` only
- **WHEN** `listSourcesOfProject(p1, "production", { limit: 10, offset: 0 })` runs
- **THEN** it returns `s1` with its state and `s2` with no state, and a total of 2

#### Scenario: A source page gives the newest attach first

- **GIVEN** project `p1` with source `s1` attached at `T`, and source `s2` attached at `T + 1`
- **WHEN** `listSourcesOfProject(p1, "production", { limit: 10, offset: 0 })` runs
- **THEN** it returns `s2`, then `s1`

#### Scenario: A source page gives the counts of the report only

- **GIVEN** project `p1` with source `s1`, whose `production` report holds its counts and 100 skipped paths
- **WHEN** `listSourcesOfProject(p1, "production", { limit: 10, offset: 0 })` runs
- **THEN** the row of `s1` holds the counts of the report and no path of it

#### Scenario: A source page sorts only the links

- **WHEN** `EXPLAIN QUERY PLAN` runs on the page statement of `listSourcesOfProject`
- **THEN** its one `USE TEMP B-TREE FOR ORDER BY` is in the subquery of `project_sources`, and the searches of `source_states` and `source_reports` come after that subquery

## REMOVED Requirements

### Requirement: Analysis inputs mapped to four columns

**Reason**: Migration 14 drops `analysis_inputs`.

**Migration**: Requirement "Source read and write functions".

### Requirement: Bulk helpers for recovery

**Reason**: `relocateRawInputPrefix` goes with `analysis_inputs`. Requirement "A relocate moves the sources, and a heal does not" replaces it, and requirement "Bulk helpers for the prune" keeps `deleteAnalysesForAnchor`.

**Migration**: None.

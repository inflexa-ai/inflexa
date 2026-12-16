# Design

Evidence pins: this repository at `e7b5ec2f5`. Paths are relative to the root of the repository. See
proposal.md for the motivation. The harness side is the change
`harness/openspec/changes/archive/2026-12-16-project-runtime-boundary` ("the harness design" below), with its decisions
1 to 11 and its contracts H1 to H8 and P1.

## Context

- An analysis lives in the folder where a person made it. The folder is an anchor, with the marker
  `.inflexa/id` (`cli/src/modules/anchor/anchor.ts:54-104`), and the workspace of the analysis is
  `<anchor>/.inflexa/analyses/<slug>` (`cli/src/modules/analysis/output.ts:19-24`).
  `analyses.anchor_id` is `NOT NULL` (`cli/src/db/primary_migrations.ts:39`).
- A project is a name with no folder (`cli/src/db/primary_migrations.ts:21-28`). `analyses.project_id`
  can be null (`:40`), `createAnalysis` takes it as optional (`cli/src/modules/analysis/analysis.ts:21-30`),
  `analysis set-project` clears it (`openspec/specs/projects/spec.md`, "Attach, move, or clear"), and
  `deleteProject` sets it to null (`cli/src/db/primary_mutation.ts:157-172`).
- `PRAGMA foreign_keys = ON` (`cli/src/db/primary.ts:21`). A rebuild of `analyses` cascades into its
  children (`cli/src/db/primary_migrations.ts:470-472`, the note of migration 11).
- A migration is SQL text only: `Migration = { version; up: string }` (`cli/src/db/util.ts:88-91`).
  `runMigrations` reads the version outside the transaction (`cli/src/db/primary_migrations.ts:555`), and
  runs each migration in one transaction (`:560-563`).
- The CLI builds a `Scope` of an analysis with no project in the chat turn
  (`cli/src/modules/harness/turn.ts:131`), the run launch (`cli/src/server/routes/runs.ts:483`), the dev
  replay (`cli/src/modules/harness/dev/run.ts:257`), the embedding boot probe
  (`cli/src/modules/harness/runtime.ts:389`), and the embedding setup check
  (`cli/src/modules/embedding/setup.ts:266`). The last two use a synthetic analysis id.
- The data that a person names belongs to one analysis: `analysis_inputs`
  (`cli/src/db/primary_migrations.ts:48-66`), staged into `data/inputs/local/` of that analysis,
  hardlink first, with symbolic links followed and dot entries kept
  (`cli/src/modules/staging/staging.ts:117-118`, `:165-178`, `:300-310`). A hardlink shares the inode of
  the source, thus an edit in place of the source changes the staged bytes. `classifyInputPath` refuses
  no path (`cli/src/modules/analysis/input.ts:22-70`), and `manage_inputs` adds a path in the folder of
  the analysis with no approval (`cli/src/modules/harness/inputs_tool.ts:81-86`).
- The local server serializes the profile drives of each analysis in one queue, with a 500 ms debounce
  in memory after an input change (`openspec/specs/local-server/spec.md`, "The server keeps the
  coordination that one process needs").
- One local server runs for each data root and each build channel. The dev and the production channels
  share `agent.db` and the data root (`cli/src/lib/env.ts:658`), and each has its own Postgres
  (`cli/src/lib/env.ts:601-604`, `postgres-dev`). This change gives the dev build its own SQLite file,
  `agent.dev.db`, the same suffix as `server.dev.json` and `postgres-dev` (a decision of the user, card
  C34). Thus no two channels share a SQLite file, and no table of a source holds a channel.
- The data root holds `credentials.json`, `mcp-tokens.json`, `license-key`, `server.json`, and the
  proxy credentials (`cli/src/lib/env.ts:655-742`). `INFLEXA_DATA_DIR` can put it anywhere.
- `POST {A}/artifacts/resolve` gives the host path of the file reference of a card, and a client opens
  that path later (`cli/src/server/routes/artifacts.ts:147-176`). `report_pages.ts:124-160` serves the
  files of the session folder of a report page. The machine routes under `/api/v1/fs` read each path of
  the machine for the person (`cli/src/server/routes/fs.ts:970-994`).
- A move of a folder updates `anchors.cached_path` (`updateAnchorCachedPath`), and
  `relocateAnchorPrefix` rewrites the absolute input paths under a moved prefix
  (`cli/src/modules/anchor/backstop.ts:119-128`).
- Probe on macOS 26 (APFS) with Bun 1.4.4:
  - `copyFileSync(src, dst, constants.COPYFILE_FICLONE_FORCE)` of a 200 MB file took 0.1 ms. The clone
    has its own inode. A write in place into the source changed the change time of the source and left
    the bytes of the clone unchanged. SHA-256 of 200 MB took 83 ms.
  - A clone from `/dev/fd/{fd}` fails with `EINVAL`, and Node has no clone of a descriptor.
    `fclonefileat(srcfd, dirfd, name, 0)` of libSystem, called through `bun:ffi`, cloned a 200 MB file
    from an open descriptor in 0.31 ms. The clone had its own inode, and a later write into the source
    left the bytes of the clone unchanged. On Linux, `ioctl(dstfd, FICLONE, srcfd)` takes descriptors
    too (`ioctl_ficlone(2)`); not probed.
  - The home folder of a person on macOS carries the ACL `group:everyone deny delete`.
  - `realpathSync.native("/users/RKRAJLA")` gives `/Users/rkrajla`, and
    `realpathSync.native("/System/Volumes/Data/Users/rkrajla")` gives `/Users/rkrajla`, with the same
    `(st_dev, st_ino)` for both paths. Thus `realpath(3)` gives the case of the disk and one path for a
    firmlink.

## Goals / Non-Goals

**Goals:**

- Answer the five questions of issue #1035: the default UX, the migration of the local database, the
  default mounts, the local staging, and what the TUI and Flamme show and refuse.
- Realize each obligation of an embedder of the harness design (decision 11) in the CLI.

**Non-Goals:**

- The harness boundary, the cloud host, and product code.
- The delete of the existing `data/inputs/` trees and of the analysis profile in the harness. The CLI
  stops writing and driving them. It moves each old tree out of the workspace root and deletes no byte
  (decision 2).
- Workspace search over other analyses (harness decision 7).

## Decisions

### 1. The project of a folder (question 1)

A project gains an optional home folder, `projects.anchor_id`. At most one project has a given folder.
"The project of a folder" is the project whose `anchor_id` is the anchor of that folder.

The creation of an analysis selects its project in this order:

1. The project that the person names (`inflexa new --project`, the project field of the TUI dialog,
   the field `project` of `POST /api/v1/analyses`, an id or a name).
2. Else the project of the folder of the analysis.
3. Else a new project with that folder as its home. Its name comes from the base name of the folder by
   the name rule below.

**The name rule.** One function in `src/lib/` makes a project name from a folder, for the creation and
for the migration. It is in `src/lib/`, because the code step of the migration is in `src/db/`, which
imports no module. It removes each control character, line or paragraph separator, and bidi format character
(the rule of the project map of the harness, decision 4), cuts to 248 code points, and then trims. An
empty result gives `Project`. When a project has that name, it adds ` (2)`, ` (3)`, and so on. Thus the name
stays in the limit of `Str256` (`cli/src/lib/types.ts:39-48`), and a folder name cannot put an escape
sequence into the terminal.

The creation checks the source paths of the request first (decision 3), then makes the anchor and its
marker (`getOrCreateAnchorForCwd` writes the anchor row before the slug check,
`cli/src/modules/analysis/analysis.ts:258`). Then one `IMMEDIATE` transaction makes the folder project,
the analysis, and the sources. Thus a refused path leaves no analysis and no project. The response and
`inflexa new` name the project and tell when it is new.

A person can still make a project with no folder (`inflexa project new`) and move an analysis into it.
An analysis keeps its workspace in its own folder whatever its project is.

Alternatives:

- One project for each folder, with no other project. Refused: it removes `project new` and the
  grouping of analyses of many folders, which the CLI has today.
- A project chosen by a prompt at each creation. Refused: the harness design and the UX rules ask for
  no step before the work.

**No project is not a state.** `set-project` takes a required project. `PATCH {A}` refuses
`project: null` with 400 `validation_error`. The TUI picker and Flamme offer no "None" row.

**A stable project while work runs (harness decision 3).** The server holds one lock in memory for each
project. The open of a turn, the launch of a run, a change of the project of an analysis, the delete of
an analysis, and a remove of an item take it. Each reads `analyses.project_id` (a remove: the project
of the route), takes the lock of that project, and reads the id again under the lock: a different id
releases the lock and starts again. A change of the project takes the locks of the old and the new
project, in the order of their ids, reads the busy reasons (`cli/src/server/busy_gate.ts`), refuses with
409 `busy` and `details.reasons` while the analysis has active or paused work, and writes. Then, under
the same locks, it moves the rows of the analysis in the file index of the harness to the new project
(`moveFileIndexToProject`). A change into the same project moves the index again, thus it repairs a move
that failed, but not while the analysis has work: the open of that work moved the index, and a move then
can deadlock with the index writes of the work. A failed move keeps the change, because the harness moves the index at the next turn open
or plan approval of the analysis. The open of
a turn and the launch of a run hold the lock while they start the work. Thus no session carries a
project that a move replaced, and no work of a sibling starts while a delete of an analysis checks the
project. The creation of an analysis that joins a project that exists takes the lock of that project
around the file-system check below and its `IMMEDIATE` transaction, thus two joins from two volumes
cannot both pass the check. The check holds the lock for at most its deadline of 2 s, thus a turn open
or a run launch of the project waits at most that long while a join checks a folder that does not
answer. A wake turn starts in the harness (`harness/src/app/chat-turn-workflow.ts:414-470`), which calls
the hook `onTurnStarted` of the CLI with the analysis id and the origin `notification` (`:1019-1029`).
The hook returns before the turn starts its work, thus a lock that it takes is not held while the work
starts, and it gets no project id of the session to compare. Thus the CLI takes no lock there. The port of
`ResolveProjectView` refuses a session whose project is not `analyses.project_id` of its analysis,
thus a wake turn or any other path that skips the lock fails closed at its first read.
A project that a concurrent delete removed gives 404 `not_found`: `insertAnalysis` and
`updateAnalysisProject` read the project row inside their `IMMEDIATE` transaction (section "Queries and
mutations").

**One file system for each project (harness decision 11).** The sibling rule of the harness compares
the change time of a sibling file with a time of the own tree, thus the workspace roots of the analyses
of a project must be on one file system. The CLI refuses each join that breaks this, and it hides no
sibling. A join is the creation of an analysis in a project, and a change of the project of an
analysis. Under the lock of the target project and before the write, the server reads the folders of the
analyses of that project (`listAnchorPathsOfProject`) and `stat`s them in a queue of width 4, with one
deadline of 2 s for the whole check, and it stops at the first folder whose device is not the device of
the folder of the joining analysis. It keeps one `stat` in flight for each folder, the rule of
`probeMarker` (`cli/src/modules/anchor/anchor.ts:122-155`), because the deadline stops the wait and not
the call, and a call on a hung mount holds its thread (`cli/src/lib/env.ts:133-140`). A mismatch
refuses with 409 `other_file_system` and names that folder. A folder that is absent or does not answer
before the deadline does not count. An empty project accepts each analysis. A folder project holds the analyses of
its one folder, thus a creation with no named project meets this refusal only after an earlier move
into that project from another volume. The message then asks the person to name a project.

**A delete never leaves an analysis without a project.** `DELETE /api/v1/projects/:projectId` refuses
with 409 `conflict` and `details.analysisCount` while the project holds an analysis. The foreign key
`analyses.project_id` has no `ON DELETE` action, thus SQLite refuses the delete under
`foreign_keys = ON` in the delete statement itself. The route maps that refusal to the 409, and reads
the count only for the message. A read before the write is no guard, because it races a move of an
analysis into the project. A delete of an empty project deletes its sources (decision 4) in the same
transaction. A folder project can become empty when its last analysis goes. It stays, and the next
analysis in that folder joins it.

**Anchors.** A copy of a folder gets a new anchor id (`giveCopyNewIdentity`,
`cli/src/modules/anchor/anchor.ts:349`), thus the copy has no folder project, and its next analysis makes
one. A prune of a dead anchor deletes its analyses first (`deleteAnalysesForAnchor`,
`cli/src/db/primary_mutation.ts:143`), and `projects.anchor_id` has `ON DELETE SET NULL`, thus the
project stays as a project with no folder. A prune touches no source, because a source has no anchor
(decision 4). A folder in the home folder, the home folder itself, and a folder in another anchored
folder each get their own folder project. The folder of a project mounts nothing (decision 3), thus its
place exposes nothing.

### 2. The migration of the local database (question 2)

One migration does the whole change in one transaction: the home folder of a project, the folder
projects of the analyses without a project, the sources from the inputs, and the triggers that make
`analyses.project_id` required. Section "Schema and migration" holds the statements.

- `Migration` gains a code step in the same transaction, because the backfill mints UUIDv7 ids and
  applies the name rule. SQLite has no UUIDv7 function.
- `NOT NULL` comes from two triggers, `BEFORE INSERT` and `BEFORE UPDATE OF project_id`, that abort a
  null project. A rebuild of `analyses` is refused: it cascades deletes into the children of the table.
- Each analysis without a project, or with a project whose row is gone, moves into the project of its
  folder. An analysis with a project keeps it.
- A folder whose analyses all belong to one project with no home, where that project holds no analysis
  of another folder, gets that project as its home, when the anchor row of the folder exists. Thus a
  folder whose analyses share one project keeps it as the default.
- Each input becomes an item of the Local files source of the project of its analysis, one item for
  each absolute path in that source. The migration applies no source rule, because a migration reads no
  disk and the rules compare identities on the disk (decision 3). The first pass of the source applies
  each rule to each item, and a refused item stages nothing and shows `refused` with its rule. Before
  that pass, the item list applies the string rules of decision 3. An input whose anchor row is gone, or
  whose path is not absolute, becomes no item,
  because its absolute path is unknown. The migration writes each such input to the log at the level
  `warn`, with its count.
- The migration marks each analysis in `legacy_input_moves` for the legacy move below.
- The migration never fails on a row that a hand edit left: a dead anchor, a dead project, or a dead
  path. The file is the property of the person (`cli/CLAUDE.md`, "Local state can go out of agreement").
- Before migration 14, under the instance lock `db-migrate`, the runner writes a copy of the database
  to `{data root}/agent.db.pre-14` with `VACUUM INTO`, through a partial file and a rename. That copy
  is the rollback (Migration Plan). A copy that fails, also on a full disk, refuses the migration with
  `migration_failed` and the free space that it needs.

The Postgres side needs no step of the CLI. The first harness migration of the release ends each
workflow of the old release (harness decision 3). A server of a channel stops before the server of the
new release of that channel starts, thus no rolling update crosses the change. The dev build has its
own `agent.dev.db` (C34), thus a dev build never migrates the database of a release binary. The first
start of a dev build of this change makes `agent.dev.db` empty: the dev data of the developer before
this change stays in `agent.db`, which the dev build no longer reads.

**The old `data/inputs/` trees.** In the old trees, the staging kept dot entries, followed symbolic
links, and made hardlinks to the live files. Each sibling mounts the workspace root of an analysis,
thus a sibling could read these trees. Migration 14 writes the id of each analysis into
`legacy_input_moves`, and the view leaves out each sibling with a row (decision 6), with no file
system call. The legacy move of an analysis reads the marker `.inflexa/id` at `cached_path`, and acts
only when the marker names `analyses.anchor_id`, the identity rule of the sibling mount
(`cli/src/modules/anchor/anchor.ts:246-254`). Then it renames
`<anchor>/.inflexa/analyses/<slug>/data/inputs` to `<anchor>/.inflexa/legacy-inputs/<slug>` (`<slug>-2`,
`-3`, and so on when that name exists), with one rename on one file system, and deletes the row of the
analysis when the rename is done or when the workspace root has no `data/inputs`. A folder that is
absent, a marker that is absent or names another anchor, and a rename that fails each keep the row.
Thus another folder at an old path never clears a mark. The move runs in the background at each start
of the server for each mark (`listLegacyInputMoves`, in pages), and at each open of an analysis chat for
the marked siblings of its project (`listLegacyInputMovesOfProject`), with one attempt in flight for
each analysis and at most 4 at a time. No route and no host read waits for it. A marked sibling is on a
disk that is absent or did not answer at those times, thus the person cannot read it either, or its
folder refuses the rename (Risks). When its disk returns, the next chat open of the project moves its
tree, and the next view shows it. The legacy folder is outside each workspace root and each mount. No
byte is deleted. An old PROV record that names a path under `data/inputs/` keeps its hash, and its path
no longer opens.

### 3. What the CLI mounts: the Local files source of a project (question 3)

The CLI mounts only what a person names. It mounts no folder by default: not the folder of the
analysis, not the folder of the project, and not the home folder. A default mount of the folder of an
analysis would expose each file in it that has no dot, also a secret. A new folder project has no
source.

**One Local files source for each project (a decision of the user, 2026-12-17).** Each file and each
folder that a person or the agent adds from the local disk, in any analysis of a project, is an
*item* of one source of that project: its Local files source, of the kind `local`, with the name
`Local files`. The first add of a project makes the source. The harness sees one source, one mount,
and one profile (harness decision 9), and the profile absorbs again only the files that changed (the
incremental absorb of harness decision 9). A later kind of source, for example a mount of an object
store, is its own source of the project. The CLI never makes one source for a machine or for a
location: two projects that add one folder get two sources, each with its own links and its own
profile, because a source shared by two projects would show the files of one project to the other.

- A person adds an item with `inflexa new <paths>`, `inflexa source add`, the TUI picker, Flamme, or
  the `manage_sources` tool of the agent after the approval of the person.
- The CLI stores the canonical real path of an item. The server normalizes each given path (a
  relative path of the agent, which `list_launch_dir` gives and an agent can write as `./x`, joined to
  the real path of the folder of the analysis first), applies the dot rule below to the normalized
  path, then resolves the real path with `realpath(3)`, which opens no file, thus a named pipe that the
  agent made blocks nothing. Thus one location gets one answer, whatever the form of its path. A path
  that does not resolve is refused. The server applies the rules below before it asks the person, and
  the approval request of `manage_sources` shows the real path. The server refuses an add of the agent
  whose real path is not that joined path, or not its given absolute path, thus a symbolic link cannot
  carry the agent to a location that the person did not see. A person who names a path through a link
  gets the real path in the result. On win32 the agent gives only a relative path (decision 10).
- **The entry of an item (folder-keyed layout, user decision C40).** Each item has an entry, the name of the item in the staged tree of the
  source: a folder item stages its tree at `files/{mountDir}/{path in folder}`, and a file item stages at
  `files/{mountDir}/{fileName}` where `{mountDir}` is the folder name of its distinct parent folder. All files
  from the same parent folder share that `{mountDir}` (1,000 files from one folder share one staged folder, and
  files of one folder never clash). A folder item keeps its own folder name as `{mountDir}`; a file item whose
  parent is a filesystem root uses `root`. When two distinct folders have the same name (compared with no regard
  to case via `entry_key`, the Unicode fold of the entry and `/`, because APFS and NTFS would put `Data` and
  `data` into one staged folder), the second folder gets a short deterministic suffix `{name}-{8hex}` (8 hex
  characters of SHA-256 of the folder path), cut at a UTF-8 boundary so the segment stays within 255 bytes; if
  that still collides (for example with an uncleaned tombstone), it falls back to `{name}-{12hex}` from the
  item id. There is no per-file numbered-name allocator. The server decides the entry at the add, in the
  transaction of the add, and never changes it. Thus the path `/project/{sourceId}/{entry}/...` of a file stays
  the same in PROV, in a plan, and in the memory of an agent. An entry is never empty, thus a record never has
  the empty path that the path rule of the harness refuses. A source has no limit of items: the sandbox mounts
  one folder for each source (harness `project-read-view`).
- An item that the source holds already is not added again. The source stays while its project
  exists, also with no item.
- **The remove of an item takes its files away before the next work.** A remove takes the lock of the
  project (decision 1) and refuses with 409 `busy` while an analysis of the project has live work. Under
  the lock, it writes a tombstone (`removed_at` of the item row) in one committed statement, then renames
  `files/{entry}` to `.trash/{random}` of the root under the publish lock of the source (decision 5),
  and then answers. A tombstoned item is no live item: the item list and the walk skip it, and a new add
  of its path makes a new item. The entry of a tombstone is not used again while the tombstone row
  exists: the clash rule counts it, thus a new add of the same name gets another entry. A pass of the
  source removes `.trash/` and the records of the entry, marks the profile pending, and only then
  deletes the tombstone row. The server, before it listens, and each pass, at its start, rename the
  entry of each tombstone that still has `files/{entry}` (decision 4, "The tombstones at the start"):
  a stop between the tombstone and the rename leaves a tombstone whose files the next start moves
  before any turn, never files with no tombstone.

**The source rules.** The CLI refuses an item when its given path has a segment that starts with a
dot, or when its canonical real path:

- does not resolve, or breaks the path rule of the harness (the length and the forbidden characters,
  each control character among them, thus a path cannot put an escape sequence into a terminal or a log)
- is the root folder, the home folder, or a folder that holds the home folder
- is, holds, or is under the data root, the default data root, or the config folder of the CLI
  (`cli/src/lib/env.ts:655-782`). This keeps `credentials.json`, `server.json`, `license-key`,
  `auth.json`, `prov_key.json`, and the roots of the sources out of each source, and a pass never
  stages its own output.
- has a segment that starts with a dot. This covers `.inflexa`, thus each analysis output stays out of
  the staged files (the spec `project-staging` of the harness), and a sibling output is readable only
  at `/{siblingId}`. It also covers `~/.ssh`, `~/.aws`, `~/.local`, and a file item `.env`.

"Is", "holds", and "is under" compare identities, not strings: the `(st_dev, st_ino)` of the source and
of each folder above it, against the identity of each protected folder and of each folder above it.
Thus a second path to a protected folder is refused too: a bind mount or an automount on Linux. On
macOS, `realpath(3)` gives one path for a firmlink (`/System/Volumes/Data/Users/<name>` gives
`/Users/<name>`, with the same identity, a probe on macOS 26) and the case of the disk, thus no rule
folds case. The rules apply at each add, and again to each item at the start of each pass, before the
pass makes or writes a file of that item. The pass writes the rule that refuses an item into the
state of the item (`source_item_states`). A refused item stages nothing, and shows `refused` with its rule; the other items of the source
stage. The pass removes the staged files and the records of a refused item, the same as a removed item
(decision 3), and marks the profile pending, thus no sandbox, no read tool, and no next profile reads
them. A refusal is a rule of the machine or of the CLI, thus the staged copy goes, also when the item
was staged before. The string rules read no disk: the dot rule, the
path rule (on each segment of the host path, with the separator of its form, decision 10), and a
compare of the stored path with the real paths of the protected folders and of the folders above
them. The item list applies them to an item with no pass, thus an item that the
migration made from the input `/Users/ana` shows `refused` before its first pass.

**The walk of a folder item.** The walk skips each entry whose name starts with a dot, each symbolic
link, each entry that is not a regular file or a folder, each folder whose identity is a protected folder
or a folder above one (a mount of the data root inside an item), the noise folders, and the files that
the harness quarantines (`project-sources` lists both; they are the lists of the retired
`input-staging`). It reads names as bytes, and it refuses a name that is not valid UTF-8. Two names of one folder that differ only in case or in the Unicode normalization (`A.csv` and `a.csv`,
or `é.csv` in NFC and in NFD) would share one staged file on a file system that ignores case or
normalization. The walk compares the names of a folder by the fold of the entries (decision 3, the NFC
form and the case fold). Of names with one fold, it stages the name that has a record already, else the
first in byte order, and skips each other one with the reason `case_clash` in the report. Thus a later
name of the same fold never replaces a staged name, and a pass never publishes two names of one fold. A file whose
path breaks the path rule of the harness is not staged. An entry that the walk cannot read (`EACCES`,
`EIO`) is skipped and keeps its staged copy and its record, thus a change of a mode loses no copy. The
report of the pass counts each skip and each refusal by its reason, with at most 100 paths of each
reason, thus a person sees why a file of the folder is not in the source. The reason of a skipped
symbolic link tells the person to add the target of the link as an item. Decision 5 gives the rule
against a swap during the walk.

A person who names a folder exposes its other files to the agent: that is model A of the harness
design, which the user decided. A secret file with no dot in a named folder is readable. The CLI
accepts this because the person named the folder, and the item list shows each file of an item.

### 4. The sources of a project, and their roots

- **The keys.** A source row belongs to one project (`sources.project_id`), and a project has at most
  one source of the kind `local`. An item row (`source_items`) holds the canonical real path of the
  item, unique in its source, and its entry, unique in its source. A key relative to the nearest anchor
  is refused: an anchor made later above an item gives a second key for the same location.
- **A move of a folder.** A passive heal of an anchor writes only the anchor row, and rewrites no item
  path. The heal cannot tell a moved folder from a new folder at the old path: after
  `mv /data/trial /data/trial-v1; mkdir /data/trial`, an item `/data/trial/counts` of a project of the
  new folder must keep its path. Only `inflexa relocate`, an act of the person, rewrites the path of
  each item at or under its old prefix, through `relocateAnchors` in the transaction of its anchor rows
  `relocateAnchors` in the transaction of its anchor rows (section "Queries and mutations"). When a whole
  parent folder moves keeping its folder name and no other parent folder shares its mount, the moved item
  keeps its id and entry; when a relocate changes an item's parent folder or splits a parent folder, the
  old row becomes a tombstone and a new live row is inserted under the mount of the new parent folder so a
  mount never holds two distinct parent folders. When the new path of a moved item is already a live item
  of the same source, the moved item becomes a tombstone, and the next pass removes the staged files of
  its entry, the same as a remove. The
  bulk form `inflexa relocate --from <old> --to <new>` rewrites the items under the old prefix also
  when no anchor is under it: after a passive heal moved the anchor, and for an item with no anchor
  above it. Today the bulk form ends with no write when no anchor is under the prefix
  (`cli/src/modules/anchor/backstop.ts:120-123`), and the pair form needs the old path of a tracked
  anchor (`:100-101`). After a passive heal, an item under the old path shows `unreachable`, or stages
  the folder that is now at that path, until the person runs the bulk form, or removes the item and
  adds the new path.
- **The source name** in the view of the harness is `Local files`.
- **One build, one database.** The server of a build channel has its own `agent.db` (C34), its own
  Postgres, and its own sources dir. Thus each fact of a source is in one place: the rows of
  `source_states` (the staged bytes and the pending profile), of `source_reports` (the report of the
  last pass), and of `source_item_states` hold no channel.
- **The root** of a source is `{sources dir}/{sourceId}`, with `files/`, `profile/`, and `.staging/`. The
  sources dir is `{data root}/sources` for the production channel and `{data root}/sources-dev` for the
  dev channel, the same split as `postgres-dev` (`cli/src/lib/env.ts:601-604`). The root never depends on the folder of the source, thus a move of that
  folder moves no staged byte.
- **The modes.** The sources dir and each root have the mode `0700`, thus no other user of the machine
  reaches a staged file through the root, whatever it knows of a source id. Under `files/`, each folder
  has the mode `0755`, and a copied file `0444`. A linked file keeps the mode of the file of the person,
  because a mode belongs to the inode, and the CLI never changes a file of the person (decision 5). The
  sandbox mounts `files/` with a bind mount, and on an engine that shows the true owner of a file
  (`harness/src/sandbox/workload-identity.ts`, `host-preserved` and `unsupported`) the workload is
  another user. Thus a file that only its owner can read is not readable in such a sandbox, the same as
  an input before this change (Risks). The bind mount starts at `files/`, thus the workload does not
  pass through the `0700` folders. The CLI never gives a staged path to an opener (decision 6), thus no
  editor writes through a staged link. On win32 the CLI sets no mode (decision 10).
- **The id.** A source id is a UUIDv7, a safe id, never `project`, and never used again.
- **The delete of a source.** The source of a project goes with its project: the delete of a project
  with no analysis deletes its source rows by the cascade, in the transaction of the delete. After the
  commit, the cleanup runs in the queue of the source (decision 5), after each queued pass. It cancels
  the pending profile trigger of the source, calls `removeSourceProfiles({ sourceIds: [sourceId] })`
  (H2), deletes the records of the source from `cortex_source_files` (H6), removes the package farm of
  the source (decision 6), and removes the root last. A queued pass of a source whose row is gone stops
  and writes nothing.
- **The tombstones at the start.** Before the server listens, it renames the entry of each tombstone
  that still has `files/{entry}` to `.trash/` of its root (decision 3). This step reads only SQLite and
  the sources dir, thus it needs no runtime. It runs synchronously and takes no publish lock, because
  no route and no pass runs before the bind. A rename that fails stops the start with an error that
  names the entry, because a server that listened would mount a removed file. Thus no turn and no run
  meets a removed file after a stop between a tombstone and its rename.
- **The start sweep** runs in the background at the ready edge of the runtime, because it needs the
  Postgres of the channel. Each route serves during the sweep, the setup routes too. The queues of the
  sources start after the sweep, thus no pass or trigger races it. The sweep:
  - removes each folder in the sources dir that is a real folder (not a symbolic link), whose name is a
    UUIDv7, and that names no source row, after its profile, its records, and its farm
  - reads the distinct source ids of the source ledger and of `cortex_source_files` in its Postgres
    (H6, a loose index scan), and for the ids that SQLite does not hold removes the profiles with
    `removeSourceProfiles` and the records, one call of each for each chunk of 500 ids (H2, H6)
  - runs the orphan reconcile of the source ledger (harness decision 9)
  - arms the profile trigger of each source whose `source_states` row has a pending profile (decision 5)

  A sweep that fails logs its error, and the queues of the sources start in each case, thus a failed
  read of Postgres stops no pass. The legacy move of decision 2 runs apart, at each start, with no wait
  for the runtime. A row with no
  root folder is normal: the migration makes such rows, and the next pass stages them. Thus each
  disagreement of SQLite, Postgres, and the disk ends at the next start.

### 5. Local staging (question 4)

**No copy of a source (a decision of the user, 2026-12-17).** A source can hold tens of GB, thus the
CLI never copies or clones the files of a source when a link is possible. It stages each file as a hard
link to the file of the person, as the inputs did before this change. Only a file that cannot be linked
is copied, and the person sees a warning before the copy (`copyWarning`).

**Why a link, not the original folder as the root.** The preferred form, the original folder as the root
of the source with nothing staged, does not fit the port of the harness (`project-runtime-boundary`,
decisions 4 and 5): the harness mounts `{root}/files` and writes its profile tree into `{root}/profile`;
its staging contract (`project-staging`) keeps each hidden entry, each output of an analysis, each
symbolic link, each special file, and each partial file out of `files/`. A folder of a person holds all
of these: a `.env`, the `.inflexa/` of the analyses of its folder, links, and files that a tool writes
now. A bind mount shows each of them to the agent, and one mask mount for each hidden entry has no
bound. A symbolic link does not work either: a bind mount of `files/` does not follow a link that points
outside its folder, and the read rule of the harness refuses each link. A hard link is a second name of
the same file: the bind mount and `ReadAccess` see a regular file, and the farm under `files/` holds only
the entries that the walk keeps.

| | Hard link | Byte copy |
| --- | --- | --- |
| Bytes on disk | none | one more copy |
| Time | one link for each file | a read and a write of each byte |
| An edit in place of the source | changes the staged bytes (accepted) | leaves the staged bytes |
| Needs | the file system of the sources dir, a file system with links (APFS, ext4, XFS, Btrfs, NTFS), and the right to link the file | nothing |

**Open by descriptor.** The pass opens each folder and each file of a source with the confinement rule
of `ReadAccess` (harness decision 4), and reuses its primitive: `O_RDONLY|O_NOFOLLOW|O_NONBLOCK`, the
real path of the descriptor inside the real root of the source (`/proc/self/fd` on Linux,
`O_NOFOLLOW_ANY` from the real root on macOS, the check of the real path before the open on win32), and
`fstat` of a regular file or a folder. It lists a folder through its descriptor. Thus a folder that a
writer swaps for a symbolic link during the walk cannot move the walk outside the source, and a named
pipe or a device does not block the pass.

**Link, then prove the link.** A hard link takes a path, not a descriptor (`linkat` with
`AT_EMPTY_PATH` needs `CAP_DAC_READ_SEARCH`). Thus the pass links the path of the open file into
`.staging/{random}` of the root, then compares the `(dev, ino)` of the new link with the `fstat` of the
open descriptor, as `bigint`. A writer that swapped a folder above the file between the open and the link
gives another inode: the pass removes the link and tries the file again at the end of the pass. Thus
the staged entry is exactly the file that the confinement rule opened, and never a file outside the
item. A link changes the change time of the inode (`inode(7)`), thus the pass takes the `fstat` of the
descriptor again after the link: that is the baseline of the hash and the version tag of the record.

**The copy.** When the link fails with `EXDEV` (another file system, also a mount inside the item),
`EPERM` or `EACCES` (Linux `protected_hardlinks` refuses a link to a file of another user that the
person cannot write), `EMLINK`, `ENOTSUP`, or `EOPNOTSUPP` (exFAT, FAT, and other file systems with no
links), the pass copies the bytes from the open descriptor, up to the size of its `fstat`. On win32 the
pass also copies a file whose mode has no write bit (the read-only attribute): the attribute belongs to
the file, thus a link would carry it, and Windows refuses the remove and the replace of a read-only
entry. The CLI has no clone: each file system of the table that clones can link too, and a link costs no
second inode.

**A copy needs no stored mark.** A staged entry is a link when its inode is the inode of the file of the
item, and a copy otherwise. Each pass reads both with the `lstat` of the staged entry and the `fstat` of
the open file, thus no record and no column holds it. The report of each pass counts the staged copies
of the source (`copied`, `copiedBytes`), the unchanged ones too.

**The copy warning.** At its start, the server links a probe file inside its sources dir once, and
keeps the result. The add routes and the probe route give `copyWarning`, and the approval request of
`manage_sources` shows it, when the sources dir cannot link, or when the device of the item is not the
device of the sources dir. They decide it after the source rules pass, and they read only the `stat`
of the item. Thus the person sees the warning before the add of an item on another device. A file that
a pass copies for a reason that the add cannot see (a mount inside the item, a file of another user, a
read-only file on win32) shows only after that pass: the view of the source gives the warning while its
last report counts a copy.

**The stage of one file**, in the one writer of its source:

1. Open the file by descriptor and `fstat` it. A path that is no longer a regular file goes to step 7.
2. The version tag is `{size}:{mtimeNs}:{ctimeNs}` of that `fstat`. When the record has an equal tag
   and a hash, and `files/{path}` exists, the stage of the file ends. An edit in place changes
   `mtimeNs` and `ctimeNs`, and a replace by a rename gives the path a new inode and the change time of
   the rename. The tag holds no device and no inode number: the device of an external disk changes with
   the order of its connection, and an exFAT or vfat inode on Linux changes at each mount, thus each
   connection would stage the item again and start a profile that no person asked for.
3. When `files/{path}` is the same inode as the descriptor (an edit in place of a linked file, or only
   a new change time from a link or an unlink of another name of the file), the pass makes no new entry.
   It hashes the descriptor up to the size of its `fstat`, then reads the `fstat` again: a change during
   the hash keeps the record with no hash and tries again (step 6). An equal hash writes the new tag and
   marks no profile. A new hash marks the profile pending, then writes the new hash, the size, the tag,
   and `staged_at`. The stage of the file ends.
4. Clear the hash of the record (H6), in the batch of step "the access plan" below, before the staged
   entry changes.
5. Link the file into `.staging/{random}` of the root, prove the link, and rename it to `files/{path}`.
   Then `fstat` the descriptor (the baseline): it follows the link and the rename, which change the
   change time of the inode on some file systems (`inode(7)`, ext4). The pass hashes the bytes from the
   open descriptor up to the size of the baseline. A copy goes another way: the pass copies from the
   descriptor into `.staging/{random}` up to the size of the `fstat` of step 1, hashes while it streams,
   and its baseline is that `fstat`, because the copy changes no inode of the person.
6. `fstat` the descriptor and `lstat` the path again. When `dev`, `ino`, `size`, `mtimeNs`, or
   `ctimeNs` differ from the baseline, the file changed during the hash: keep the record with no hash
   (a published link stays, with no hash; a copy is removed from `.staging/`), and try the file again at
   the end of the pass, at most two more times. A file that changes on each try keeps no hash, and the
   source reports it. FAT and exFAT give the modification time as the change time (Risks).
7. A copy is renamed to `files/{path}`. Then the pass writes the hash, the size, the version tag of the
   baseline, and `staged_at` of the record (H6). The pass sets no mode on a link: the mode of a link is
   the mode of the file of the person. A copy gets the mode `0444` on POSIX, and no mode on win32.
8. For a file that is gone: clear the hash, remove `files/{path}`, then delete the record. The removal
   unlinks a name in the root, and never changes the file of the person. A remove or a replace that
   fails with `EPERM` or `EBUSY` keeps the entry and its record with no hash, and the next pass tries it
   again.

**What an edit of the original changes (accepted by the user, the same as the inputs before).**

- An edit in place (the same inode) changes the staged bytes at once. Until the next pass, the record
  keeps the old hash and the old staged time. A step that reads the file in that time reads the new
  bytes, and its PROV entry names the old hash. The project-read rule of the harness compares only
  `staged_at` with the start of a step, thus it does not see the edit. The next pass finds the new tag,
  writes the new hash, and marks the profile pending.
- A replace by a rename (most editors and tools) leaves the staged link on the old bytes. The analyses
  read the old version, with its true hash, until the next pass links the new file and marks the
  profile pending.
- A delete of the original keeps its bytes on the disk until the next pass removes the staged link.
- The harness contract "a record with a hash names exactly the bytes at its path" (`project-staging`)
  holds for a copy. For a link it holds from a pass until the first edit in place after it. The harness
  states that limit in `project-staging`, "A linked file can change between two passes": a lineage edge
  of a read in that interval names the hash of the last pass. The PROV of a run thus can name a hash
  that the run did not read, and only for a file that the person edited in place after the last pass.

At its start, after the source rules pass, a pass makes `files/` when it is absent, and it empties
`.staging/`. Thus an empty source or a source that was unreachable at its first pass has `files/`, and
its profile completes as empty (harness decision 9). A partial copy of an earlier crash does not stay.

An item is not reachable when its own path is absent or cannot be read, when its `stat` fails with
`ESTALE` or `EIO`, when the folder of a folder item with records is empty, or when the parent folder
of a file item is absent or empty. An unmounted disk, and an autofs or NFS mount point that stays as an
empty folder, look like this. Such an item keeps its staged files and their records, and shows
`unreachable` in the state of the item, the rule of the retired `input-staging` ("A source that is
not reachable keeps its staged files"); the other items of the source stage. A file item whose file is
absent from a parent folder that holds other entries is gone, and its staged file goes. A person who
empties a folder item keeps its staged copy until the person removes the item: the rule errs toward
keeping data. An empty folder with no record is an empty item, `ready`. A source with no item, or with
only empty items, is `ready`, and its profile completes as empty. The kind of an item is the kind at its
add: a file item whose path is now a folder, or a folder item whose path is now a file, shows
`unreachable` and keeps its staged files, and a new add of the path changes the kind.

**The access plan of a pass.** A pass runs at each open of a chat, thus an unchanged pass must stay
cheap:

- The walk gives the paths of the source in the byte order of their UTF-8 encoding, the order of
  `COLLATE "C"`. A depth-first walk gives that order only when it sorts the entries of each folder with
  the name of a subfolder compared as the name plus `/`: the file `data.csv` comes before the files of
  the folder `data`, because `.` (0x2E) is below `/` (0x2F). The records come from Postgres in keyset
  pages of 1000 paths on `(source_id, path COLLATE "C")`. The pass merges the two sorted streams, thus
  it holds one page and one folder listing in memory, never the whole source.
- An unchanged pass of N files reads N/1000 pages, rounded up, and writes nothing. When N is a multiple of 1000, one more read finds no record, because a page of 1000 records is not known to be the last.
- The clears of hashes go in one statement for each page (`path = ANY($2)`), and the writes of hashes in
  one statement for each page (`unnest` with an upsert). H6 of the harness gives these batch accessors.
  The implementation lane adds them in the harness part of the same pull request when H6 lacks them,
  and measures the pass with `EXPLAIN (ANALYZE, BUFFERS)` on one million records.
- At most 2 passes run at a time on the machine, and a pass copies at most 4 files at a time. Thus a
  chat open of a project with many sources does not saturate the disk.
- The pass of a chat open takes a pass of the same source that waits in its queue and has not started.
  Thus repeated chat opens queue at most one pass of a source behind the pass that runs.
- A pass needs the Postgres pool of the runtime. An add before the runtime is ready writes the rows,
  and its pass waits in the queue of its source for the ready edge and the start sweep. A pass does not
  wait for a transfer of the package store: only the profile trigger waits for the sandbox gate.
- The last pass of a source writes its report into the `source_reports` row of the source, in the
  transaction of its `source_states` row (`writeSourceState`): the counts,
  the skips and refusals of the walk by reason (decision 3), and at most 100 paths that changed on each
  try. Thus a restart keeps the report.

On a file system with timestamps of one second or coarser (FAT, exFAT, HFS+), a write of the same size
in the same second as the copy is not seen (Risks).

**The publish lock of a source.** In the process of the server, the pass and the remove of an item of
one source share one lock of the publish. The pass takes it once for each batch: it reads the live
status of the distinct item ids of the batch in one statement (`listLiveItemIds`) and renames each
prepared file of a live item into `files/` in the same hold of the lock. The remove takes it for the
rename of the entry to `.trash/`. Thus a pass that read an item before its remove never publishes a
file of it after the rename.

**One writer.** The server runs each pass and each cleanup of one source in one queue for that source,
keyed by the source, the queue of the profile drives of today.

**When a pass runs.** Each pass starts from an act of the person:

- the add or the remove of an item
- `inflexa source refresh`, and the refresh action of the TUI and of Flamme
- the open of an analysis chat, for the source of its project (the drive of the open of today)

A start of the server stages nothing (`data-profile-launch`, "A client that starts the server stages
nothing"). A source that the migration made has no root until the first open of a chat of its project
or a refresh. No turn and no run launch waits for a pass. A file is readable when its rename is done.

**The profile trigger.** The harness triggers a profile after a change that a person makes through the
embedder. On one machine, each pass starts from an act of the person, and the files are the files of
that person, thus each change that a pass finds counts as a change of the person. A pass marks the
profile of the source pending in its `source_states` row (`markProfilePending`), in a committed write
before its first change of a record or a staged file:

- at its start, after it made `files/` and emptied `.staging/`, when it is the first pass of the source
  (no row), when the profile of the source is absent, or when the profile is `failed`
  and the pass comes from an add, a remove, or a refresh
- else before its first clear of a hash of a file that changed, appeared, or went
- before it deletes a tombstone, also a tombstone with no record, because `deleteTombstones` deletes
  only while the mark is set

Thus a stop during a pass never leaves a changed record with no mark, and the last write of the pass
(`writeSourceState`) never clears the mark. A refused item stages nothing. As soon as a pass detects a
refused item (before any cursor page read or `lstat`), it sets `source_states.blocked = 1` and marks the
profile pending (`markSourceBlocked`), clears the hashes of its records, renames its entry to `.trash/`
under the publish lock, and then deletes the records, the same as a revocation. A failed rename stops the
pass with `io_failed` and leaves `blocked = 1` so the source stays out of every project view until a later
pass completes cleanup with no unreachable items and `writeSourceState` clears `blocked = 0`. The refusal
of an item is its state in `source_item_states`.

A pass of a chat open does not retry a failed profile. Thus a profile that fails for its own cause
does not start again, with its sandbox and model cost, at each open of a chat. A refresh retries it
with no separate command, and a change of a file starts it again. The server calls
`triggerSourceProfile({ auth, sourceId })` (H2) for a pending source after a 500 ms debounce, in the
queue of the source, when the runtime is ready and the sandbox gate passes. It clears the mark when H2
gives `started`, `requested`, or `completed`. A stop before that keeps the mark, and the start sweep
arms it again. Thus no change loses its profile. The `auth` is the local auth of the background work
of the CLI (`makeLocalAuth`).

**Size.** No bound. When the staged bytes of a source pass 500 GB, the source view gives
`sizeAlert: true`, the TUI and Flamme show the alert on the source, and the server logs it once for
each pass.

### 6. The project boundary of the harness in the CLI

| Obligation (harness decision 11) | The CLI |
| --- | --- |
| `projectId` in each `Scope`, stable while work runs | The turn, the run launch, and the dev replay put `analyses.project_id` into the `Scope`, under the lock of decision 1. The embedding boot probe and the setup check use the synthetic project id `embedding-probe`, and the port gives them the empty view `{ siblings: [] }`, because SQLite holds no such analysis. |
| `ResolveProjectView` (H1) | SQLite reads only, with no file system call, because the harness resolves the view at each host read. `listViewSources`: each source of the project with a `source_states` row where `blocked = 0` and no tombstone (`source_items.removed_at IS NOT NULL`), with the root and the name of each. A source with no row had no pass and has no `files/`, and a source with `blocked = 1` or a tombstone stays out of the view until a pass completes revocation/refusal cleanup. Then `listProjectSiblings` with the limit 50 of the harness: the other analyses of the project by `last_activity_at` descending, on the index `(project_id, last_activity_at, id)`, with no sibling that has a legacy mark (decision 2). `listAskedSiblings` adds each analysis that the call of the harness asks for (at most 50) when it is another analysis of the project with no mark. The readable set is `all` with no mark in the project, else `allExcept` the marked ids while they are at most 1000 (`listMarkedAnalysisIds`), else `only` the 1000 unmarked ids with the newest activity (`listUnmarkedSiblingIds`), with a warning in the log that names the project, because the harness refuses a set of more than 1000 ids. Each listed sibling is in the readable set. The port reads no sibling past these bounds, because the harness calls it at each host read of a root that is not its own. The port refuses a session whose `projectId` is not `analyses.project_id` of its analysis (decision 1). The local person can read each analysis and each source of the project. |
| The view of a source scope | `getViewSource`: the source and its root, with the same test of its `source_states` row (`blocked = 0`) and no tombstone. Else the port rejects. Thus a trigger after the delete of a source or during an incomplete revocation or refusal cleanup makes no profile. |
| One id for each set of files | One Local files source for each project, and one entry for each item, which never changes (decisions 3 and 4). |
| No rolling update | A server of a channel stops before the new release of that channel starts. |
| The `auth` of the background work for H2 | `makeLocalAuth` (decision 5). The CLI wraps `createLocalRunAuthorizer`: for a source scope, the identity is `{ user: "inflexa-source-profile" }`. |
| The realizations keyed by a resource id | A source scope gets its own package farm, `source-{sourceId}`. The two channels share the package store, and a source id of one database is never an id of the other. The farm is made at the first profile of the channel when it is absent, and removed with the source. `farmSource.resolve`, `farmLockFile`, and `extendAnalysisFarm` (`cli/src/modules/harness/runtime.ts:1006`, `:1155-1157`, `:1307`) take that farm id. The sandbox gate of a source checks the image, the store, the transfers, and the farm of the source, with no input count (`cli/src/server/sandbox_gate.ts:233-241`). The usage recorder writes `scope_kind = 'source'` and `scope_id = sourceId` (`cli/src/modules/harness/usage_recorder.ts:47-49`). The source list reads these rows and shows the model cost of the profile of each source. The grain `dataProfile` of the usage view of an analysis (`cli/src/api/usage.ts:49-52`) goes, because no analysis profile runs. |
| The root under the session volume | Not applicable: the local sandbox mounts by bind mount, not by `subPath`. |
| Stage by `project-staging` | Decision 5. |
| Previews through `ReadAccess` (H8) | `POST {A}/artifacts/resolve` decides each agent path through `ReadAccess`, with the session of the local person. Each entry carries `action`: `open` only for a regular file whose extension, compared with no regard to case, is in the document list `png`, `jpg`, `jpeg`, `gif`, `webp`, `pdf`, `txt`, and `md`, whose default viewers run no formula, and no script except a PDF reader such as Acrobat Reader, which runs the script of a PDF in its own sandbox, and `reveal` for each other file (`html`, `svg`, `csv`, and `xlsx` among them, a decision of the user), each folder, and each package folder (`artifact-open`). A client opens only a path with `open`, and gives a path with `reveal` only to the reveal of `artifact-open`, which runs nothing. Each folder opener of the CLI reveals: `open-directory`, `inflexa open`, the palette command "Open output folder" (`cli/src/tui/commands.tsx:2912-2930`), and the key `o` of the file picker (`cli/src/tui/components/dialog/file_picker.tsx:390-397`). The open helper takes only an absolute path or an `http:` or `https:` URL, and refuses a NUL and a folder, because the handler of another scheme is not a browser, and an MCP server or the sign-in service chooses some URLs (`cli/src/modules/customization/mcp_tokens.ts:111-112`, `cli/src/modules/auth/auth.ts:115`). No opener of the CLI takes a shell: macOS runs the argv `open` and `open -R`, Linux the argv `xdg-open`, Windows calls `ShellExecuteW` of `shell32.dll` through `bun:ffi` in place of `cmd /c start` (`cli/src/lib/open_external.ts:72`), whose parser runs `&`, `\|`, `^`, and `%` of a path, in a worker thread after `CoInitializeEx`, because the call returns only after the shell started the handler, and WSL runs the argv `explorer.exe` with the path of `wslpath -w` in place of `wslview`, which gives its argument to PowerShell. On macOS the reveal is `open -R <item>`. Linux has no reveal of an item with no new dependency, thus there the reveal opens the pinned folder of the item, which the entry carries as `folder`: the step folder `runs/{runId}/{stepId}` at or above the item, else the workspace root. Each is inside the read-only mount of the tree, and the one read-write mount of a step is `work` under its step folder (`harness/src/sandbox/mount-plan.ts:155-162`), thus no sandbox can replace either, and a folder that an agent swaps for a link after the decision cannot move the reveal. An item under the read-write tail of a session sandbox pins to the workspace root. On Windows and WSL, `explorer /select,` reads the path after the decision and breaks on a `,` of a base name, and Explorer fetches the icon that a `.url`, `.lnk`, or `.scf` file of the folder names, also over SMB. The client cannot tell each folder that an agent writes: the workspace root, which `write_file` of the conversation agent reaches (`harness/src/workspace/paths.ts:130-142`), a step folder, and the reference store, which `download_ref` writes (`harness/src/sandbox/docker-client.ts:478-481`). Thus there each reveal shows the path of the item in the notice and opens nothing. An agent writes in the own tree and in each sibling tree, and it can swap a document for a link to a program after the decision. Thus for a path in such a tree with `open`, the server copies the bytes from the descriptor that `ReadAccess.open` opened into a new folder `{previews dir}/{uuid}/` (mode `0700`), names the file with the stem of its base name, each character outside `A-Z`, `a-z`, `0-9`, `.`, `_`, and `-` replaced by `_` and cut to 100 characters, then `-` and 8 characters of the uuid, then the extension of the list in lowercase (thus no stem is a device name of Windows such as `CON`), gives it the mode `0444`, and gives that path. The bytes and the type of the file are then the bytes and the type of the decision, no agent reaches that folder, and no text of an agent that a parser can read as a command reaches an opener. The previews dir is `{data root}/previews`, or `previews-dev` for the dev channel, and the server removes each preview older than 24 hours at its start and at each new preview. For a path under `/project/{sourceId}`, `ReadAccess` decides on the staged file. Then the server opens the original file (the path of a file source, or the path of a folder source joined with the path in the source) with the open rule of a pass (decision 5) and the source rules (decision 3), and gives the real path of that descriptor. An original is a file of the person, outside each tree that an agent writes, thus it opens in place. The server never gives a staged path, because an opener can write the path that it gets. An original that is gone, refused, or outside the real path of its source gives `degraded` with `not_found`. `out_of_scope` and `not_found` of `ReadAccess` give `degraded` with the reason. A local opener of an original reads the path later, which is a read after the decision, and H8 forbids it for a host of many persons. The CLI accepts it, because the local person can read each file of the machine through `/api/v1/fs`. Flamme reads the bytes of the path that the resolve gave through `GET /api/v1/fs/read`. No route under `{A}` gives the bytes of a file (`local-server`). Thus the TUI and Flamme show the same file: the private copy of an agent document, or the original of a source, which can be newer than the staged copy until the next pass. The report page route keeps its check of today: `serveFile` with the session folder as its only root (`cli/src/server/routes/report_pages.ts:150-157`, `cli/src/server/routes/files.ts:83`), thus a symbolic link whose real path leaves the session folder gives 403. The folder openers reveal each folder, and open none, because the opener of macOS launches a package folder, and a person can name one as a source or browse one in the picker (`local-server`, `cli-core`, `command-palette`, `file-picker`). |
| The profile trigger and the removal (H2) | Decisions 4 and 5. |
| The marker of another analysis (H7) | Decision 7. |
| Remove the directory of a deleted source | The start sweep of decision 4. |
| One file system for the analyses of a project | The join refusal of decision 1: 409 `other_file_system`. The view hides no sibling for its file system. A project that groups volumes from before this change, or from a move of a folder to another volume, stays as it is (Risks). |
| The output location fixed at the creation | The workspace of an analysis is `<anchor>/.inflexa/analyses/<slug>` from its creation. A rename moves it today (`renameAnalysisAndMoveWorkspace`, `cli/src/modules/analysis/analysis.ts:359`). From this change, a rename changes only the name and keeps the folder. The rename gate, `excludeAnalysisId` of `uniqueSlugForAnchor`, and the wire field `workspaceNotMoved` go, because their only reason was the move. |
| A delete of an analysis | The delete retires the workspace folder, and a sibling sandbox can mount it. The delete takes the lock of the project (decision 1), and refuses with 409 `busy` while any analysis of the project has live work. Thus no work of a sibling starts between the check and the delete. |
| `runs.answerAsk` with the session of the person (H4) | The ask route passes the session of the local person. The local person launched each run, thus the entry rule admits it. |
| PROV of project and sibling reads (H5, P1) | Decision 8. |

### 7. What the TUI and Flamme show and refuse (question 5)

Flamme is a client of the same routes as the TUI, thus the server holds each rule, and each client
shows the result.

Show:

- The project of each analysis: in the header and the sidebar of the TUI, in each analysis list, and
  in each analysis view of the API, where `projectId` and `projectName` are required.
- The new-analysis dialog names the project that the analysis joins: the project of the folder, or
  "new project <name>". The person can pick another project.
- The Local files of the project in place of the inputs of the analysis: the state of the source
  (`staging` with its progress, or `ready`), the staged count and size, the size alert, and the copy
  warning; and each item with its entry, its path, its kind, and its state from the last pass (`ready`,
  `unreachable` with its reason, `refused` with its rule), with the counts of the last pass. The TUI
  shows no data profile, the same as the graphical clients (a decision of the user, 2026-12-17). Each
  client shows each path with each
  control character, line or paragraph separator, and bidi format character written as `\u{hex}`, and
  each other character as it is, with no quotes: the class of the name rule, through one function in
  `src/lib/`. `printable` (`cli/src/lib/env.ts:435-445`) is not that function, because it quotes the
  value and escapes each character outside ASCII, thus `données` would show as `"donn\u{e9}es"`.
- A file reference with `fromAnalysis` (H7) shows the name of that analysis beside the file. It opens
  the file through the open analysis, by the path `/{analysisId}/{path}`, thus the current project
  decides each open, also after that analysis left the project. A file of the own analysis and a project file show no mark.

Refuse:

- A "no project" choice: no row in a picker, and 400 from the route.
- A move of an analysis with work: the TUI and Flamme show the busy reasons of the 409.
- A delete of a project with analyses: the TUI and Flamme show "Move or delete its N analyses first."
  from the 409 and offer no other action.
- An item that decision 3 refuses: the add shows the reason, and adds nothing.
- An open of a file that is not in the document list (decision 6): the TUI reveals it in the file
  manager, and runs nothing. This covers `html`, `svg`, `csv`, and `xlsx` (a decision of the user), thus
  a chart card, whose file is an HTML shell, is revealed too, and the person opens it from there.
- A join of an analysis on another file system: the TUI and Flamme show the message of the 409
  `other_file_system`, which names the folder of the project on the other volume.
- A write into a project file or into a sibling: the harness refuses it, and nothing in the TUI or in
  Flamme offers it.

Each new block of the TUI (the item states, the size alert, the copy warning, and "from <analysis>") is
an addition to the design gallery. The user approved them (card C28).

### 8. PROV

`prov_bridge` (`cli/src/modules/harness/prov_bridge.ts:87-89`) keeps the canonical path
`/project/{sourceId}/{path in source}` of a project input with `source: "project"`, and it strips the
root `/{siblingId}/` of a sibling read and names the producing analysis in `analysisId` (P1). The bus
events `prov.input_added` and `prov.input_removed` go: an item belongs to a project, not to the PROV
document of one analysis. The PROV document of an analysis records the project files that its runs
read.

### 9. The agent and the commands

- `manage_inputs` becomes `manage_sources`: it lists the items of the Local files source of the project
  of the analysis, and adds an item. It asks the person before each add, also of a path in the folder
  of the analysis, shows the real path and the copy warning in the request (decision 3), and offers no
  "always" grant. It has no `allowCopy` round trip: that round trip was the only question of an add in
  the folder of the analysis (`cli/src/modules/harness/inputs_tool.ts:81-86`), and the approval now
  covers the copy. It removes nothing: a remove takes files from each analysis of the project, thus
  only the person does it. Thus the agent cannot widen what each analysis of the project reads with no
  question.
- `inflexa source ls|add|rm|refresh [--project <p>]` replace `inflexa inputs`, and `inflexa profile`
  goes: a refresh retries a failed profile (decision 5). `source ls` lists the items of the Local files
  source with the entry, the path, the kind, and the state of each; `source add <paths>` adds items;
  `source rm <path|entry>` removes an item; `source refresh` runs a pass of the source. Without
  `--project`, a command uses the project of the nearest folder at or above its working folder that has
  a marker, the walk of the resolve of the other commands. A folder with no such project gets a refusal
  that asks for `--project`, and the command makes no project. `source rm` matches an item by its
  entry, by its stored path, or by the real path of its argument, and it removes an item whose disk is
  gone.
- `inflexa run --plan` (dev) stages nothing. It uses the staged sources of the project as they are.
- The agent policy of each command (`cli/CLAUDE.md`, "Agent command policy"), from the decision of
  2026-12-15: the agent can list the items and add an item that the person named, and it does not
  change the project of an analysis.
  - `source ls` is `auto`, with `--project` and `--json` in `safeFlags`.
  - `source add` is `blocked`: the agent adds through `manage_sources`, which shows the real path.
  - `source rm` is `blocked`: a remove is an act of the person.
  - `source refresh` is `approval`: it writes staged files and can start a profile.
  - `analysis set-project` becomes `blocked`, because a move gives each analysis of the target project
    read access to the moved analysis, and its grant today covers the whole subcommand
    (`cli/src/cli/index.ts:621-631`).
  - `relocate` becomes `blocked` (today `approval`, `cli/src/cli/index.ts:1324-1339`), because its
    `--from/--to` form rewrites the path of an item, thus what each analysis of the project reads,
    and an approval of a path repair does not show that. `prune` stays `approval`: it deletes the
    analyses of dead anchors, and it widens no read.

### 10. Native Windows (card C27)

The CLI must work on native Windows and on WSL (a decision of the user, card C27). WSL is Linux. A
item under `/mnt/c` is on `drvfs`, another file system than the sources dir of WSL, thus a pass copies
it, and the add shows the copy warning. The person can keep the data in the file system of WSL, or
use the CLI of Windows. The rest of this section is native Windows (`win32`).

- **The canonical form of a path.** A path that the CLI stores has one of two forms, and one function
  of `src/lib/paths.ts` gives the form and the canonical text of a path (`canonicalPath`):
  - POSIX: absolute, `/` separators, no trailing `/` except the path `/`, no empty, `.`, or `..` segment.
  - win32: a drive path `X:\...` with an upper-case drive letter, or a UNC path `\\server\share\...`;
    `\` separators; no `/`; no trailing `\` except the drive root `X:\`; no empty, `.`, or `..`
    segment; no device prefix (`\\?\`, `\\.\`).

  The form comes from the text of the path, never from `process.platform`. Thus migration 14 and the
  relocate read a stored path in its own form, and each win32 rule runs in the tests of each platform.
  The `CHECK` of `source_items.path` accepts each form. The path rule of the harness applies to each
  segment of a host path, split with the separator of its form; the record keys, which keep `/`, take
  the rule as it is. The key stays the real path: `realpath` gives the
  case of the disk, resolves a junction, a symbolic link, and an 8.3 short name, and gives the UNC form
  of a mapped network drive. Thus one location has one key, also on a file system that ignores case.
  A lookup with a path that the person typed (`inflexa source rm <path>`) resolves it first; when it
  does not resolve (an absent disk), it compares with the stored paths with no regard to case on win32.
- **The root rule.** On win32 each drive root and each UNC share root (`\\server\share`) is a root,
  refused with the rule `root_or_home`, because the folder above the home folder reaches only the drive
  of the home folder. The identity of a folder is `(dev, ino)` of a `bigint` `stat` on each platform,
  because an NTFS file id can pass 2^53 and a `number` loses its low bits.
- **The agent add.** On win32 the agent gives only a relative path: the server refuses an absolute path,
  a UNC path, and a path with a drive (`C:x`) on the string, before any call on the disk. Thus an agent
  path never makes the server contact a network server, whose SMB sign-in can send a response of the
  NTLM sign-in of the person. A relative path stays on the volume of the folder of the analysis. The
  real path of an agent path is compared with the joined path with no regard to case, because `realpath`
  gives the case of the disk. Each other difference (a junction, a link, an 8.3 name) still refuses the
  add with `not_real_path`. A symbolic link inside the folder of the analysis to a network server is
  followed by `realpath`; only the person or an administrator can make such a link on win32
  (`SeCreateSymbolicLinkPrivilege`), and a sandbox cannot (Risks).
- **The relocate.** A prefix is canonical in its own form. A root of either form is refused with
  `root_prefix`. The boundary of the prefix uses the separator of its form: the range
  `[prefix || sep, prefix || next(sep))`, where `next('/')` is `0` and `next('\')` is `]`. The compare
  is the binary compare of SQLite, thus the person gives the prefix in the case that `inflexa source ls`
  shows; a prefix in another case moves nothing, and the command says that no anchor and no item is
  under it. A pair of prefixes of two forms is refused with `mixed_prefix_forms`, before the
  transaction. The temporary prefix has the form of the old prefix: `/.inflexa-relocate-{UUIDv7}` for a
  POSIX prefix, and `{root}.inflexa-relocate-{UUIDv7}` under the root of a win32 prefix (`C:\` or
  `\\server\share\`). No item can be under it, because the dot rule refuses such a path.
- **Migration 14.** A stored path in the win32 form resolves with `path.win32`: an anchored input
  `data\x.csv` against the cached path `C:\trial` gives `C:\trial\data\x.csv`, and the name of a folder
  project is the `win32` base name of its cached path. A raw win32 input stays raw. Each path that is
  in neither form is skipped and logged, the same as today.
- **Staging.** The pass uses the `realpath` rule of the harness (`confined-open.ts`), a check of the
  real path before the open, because Node has no `O_NOFOLLOW` on win32. This is the rule of the read
  tools of the harness on win32. A junction that a writer swaps in between the check and the open can
  move the open outside the item (Risks). A proof of the opened file from its handle through
  `_get_osfhandle(fd)` cannot work under Bun: the descriptor of Bun is not a descriptor of the shared C
  runtime, and the call ends the process (CI, pull request #1063). A junction
  and a symbolic link count as a link of the walk, because `lstat` reports both as a symbolic link.
  The names of `IGNORED_WALK_DIRS` match with no regard to case. The record keys keep `/`, because the
  sandbox mounts `files/` in Linux, and the pass joins a key to the disk with the separator of the OS.
  - **Hard links.** `fs.link` calls `CreateHardLinkW`, which needs no right beyond the write access to
    the root, and works on NTFS inside one volume. A symbolic link needs the privilege
    `SeCreateSymbolicLinkPrivilege` or the developer mode, and a junction links only a folder; a bind
    mount follows neither, thus the CLI makes neither. An item on another volume, or on a file system
    with no links (FAT, exFAT), is copied, and the add shows the copy warning. A read-only file is
    copied (decision 5).
  - **No modes.** win32 sets no mode. A mode maps to the read-only attribute only. The attribute
    belongs to the file, thus to the file of the person through each link, and a read-only staged file
    refuses the replace by a rename and the remove. The privacy of the sources dir comes from the ACL of
    `%LOCALAPPDATA%`, the parent of the data root on win32, which gives access to the user, `SYSTEM`,
    and the administrators only.
  - **A file in use.** A rename onto a staged file that another process holds, and an open of a file of
    an item that another process locks, fail with `EBUSY` or `EPERM`. The pass counts each as a file that
    could not stage, keeps its record with no hash, and tries it again at its end and at the next pass.
- **The opener.** Task 4.8 as designed: `ShellExecuteW` through `bun:ffi`, never `cmd /c start`. Each
  reveal on win32 and WSL gives the path, and opens no Explorer view (decision 6).
- **The tests.** The forms, the `CHECK`, migration 14 of win32 rows, the relocate of win32 prefixes, the
  string rules, and `pinnedFolder` read no platform, thus they run in each CI job. The facts of Windows
  itself (the `realpath` of a mapped drive and of a junction, the `lstat` of a junction, the rename onto
  a file in use) run in a test file that runs only on win32. A `windows-latest` job of `test.yml` runs
  the cli tests of `src/db`, of the path forms, and that file (card C31). The port of the staging
  tests to win32 is a separate change, before a release of the CLI.

## Schema and migration

The connection sets `foreign_keys = ON` (`cli/src/db/primary.ts:21`) before `runMigrations`
(`cli/src/db/primary.ts:26`). Thus each step below runs with the foreign keys on, in one transaction.

### Migration 14, the SQL part

```sql
ALTER TABLE projects ADD COLUMN anchor_id TEXT REFERENCES anchors(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX uq_projects_anchor ON projects(anchor_id) WHERE anchor_id IS NOT NULL;
CREATE TABLE sources (
    id TEXT NOT NULL PRIMARY KEY CHECK (id <> 'project'),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind <> ''),
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX uq_sources_project_kind ON sources(project_id, kind);
CREATE TABLE source_items (
    id TEXT NOT NULL PRIMARY KEY,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    path TEXT NOT NULL CHECK (
        (substr(path, 1, 1) = '/' AND path <> '/' AND substr(path, -1) <> '/' AND instr(path, '//') = 0
         AND instr(path || '/', '/./') = 0 AND instr(path || '/', '/../') = 0)
        OR (instr(path, '/') = 0 AND substr(path, -1) <> '\'
            AND instr(path || '\', '\.\') = 0 AND instr(path || '\', '\..\') = 0
            AND ((path GLOB '[A-Z]:\?*' AND instr(substr(path, 3), '\\') = 0)
              OR (path GLOB '\\[^\?.]*\?*\?*' AND instr(substr(path, 2), '\\') = 0)))
    ),
    entry TEXT NOT NULL CHECK (
        entry <> '' AND substr(entry, 1, 1) <> '/' AND substr(entry, -1) <> '/' AND instr(entry, '//') = 0
        AND instr('/' || entry || '/', '/./') = 0 AND instr('/' || entry || '/', '/../') = 0
    ),
    entry_key TEXT NOT NULL CHECK (
        entry_key <> '/' AND substr(entry_key, -1) = '/'
        AND length(entry_key) - length(replace(entry_key, '/', '')) = length(entry) - length(replace(entry, '/', '')) + 1
    ),
    is_dir INTEGER NOT NULL CHECK (is_dir IN (0, 1)),
    removed_at INTEGER,
    source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX uq_source_items_entry ON source_items(source_id, entry_key);
CREATE UNIQUE INDEX uq_source_items_path ON source_items(source_id, path) WHERE removed_at IS NULL;
CREATE INDEX idx_source_items_walk ON source_items(source_id, iif(is_dir, entry || '/', entry)) WHERE removed_at IS NULL;
CREATE INDEX idx_source_items_tombstones ON source_items(source_id, removed_at, id) WHERE removed_at IS NOT NULL;
CREATE INDEX idx_source_items_removed_path ON source_items(source_id, path) WHERE removed_at IS NOT NULL AND is_dir = 0;
CREATE INDEX idx_source_items_live ON source_items(source_id, entry_key) WHERE removed_at IS NULL;
CREATE TRIGGER trg_source_items_entry_update BEFORE UPDATE OF entry, entry_key, source_id ON source_items
    BEGIN SELECT RAISE(ABORT, 'source_items.entry never changes'); END;
CREATE TRIGGER trg_source_items_tombstone BEFORE UPDATE OF removed_at ON source_items WHEN OLD.removed_at IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'source_items.removed_at never changes again'); END;
CREATE TABLE source_item_states (
    state TEXT NOT NULL CHECK (state IN ('staged', 'refused', 'unreachable')),
    rule TEXT CHECK (rule IS NULL OR rule <> ''),
    reason TEXT CHECK (reason IS NULL OR reason <> ''),
    staged_files INTEGER NOT NULL CHECK (staged_files >= 0),
    staged_bytes INTEGER NOT NULL CHECK (staged_bytes >= 0),
    skipped_files INTEGER NOT NULL CHECK (skipped_files >= 0),
    refused_files INTEGER NOT NULL CHECK (refused_files >= 0),
    item_id TEXT NOT NULL PRIMARY KEY REFERENCES source_items(id) ON DELETE CASCADE,
    CHECK ((state = 'refused') = (rule IS NOT NULL)),
    CHECK ((state = 'unreachable') = (reason IS NOT NULL))
) WITHOUT ROWID;
CREATE TABLE source_states (
    staged_bytes INTEGER NOT NULL DEFAULT 0 CHECK (staged_bytes >= 0),
    profile_pending INTEGER NOT NULL DEFAULT 0 CHECK (profile_pending IN (0, 1)),
    blocked INTEGER NOT NULL DEFAULT 0 CHECK (blocked IN (0, 1)),
    source_id TEXT NOT NULL PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX idx_source_states_pending ON source_states(source_id) WHERE profile_pending = 1;
CREATE TABLE source_reports (
    report TEXT NOT NULL CHECK (json_valid(report)),
    source_id TEXT NOT NULL PRIMARY KEY REFERENCES source_states(source_id) ON DELETE CASCADE
);
CREATE TABLE legacy_input_moves (
    analysis_id TEXT PRIMARY KEY REFERENCES analyses(id) ON DELETE CASCADE
) WITHOUT ROWID;
INSERT INTO legacy_input_moves (analysis_id) SELECT id FROM analyses;
DROP INDEX idx_analyses_project;
CREATE INDEX idx_analyses_project_activity ON analyses(project_id, last_activity_at, id);
CREATE TRIGGER trg_analyses_project_insert BEFORE INSERT ON analyses WHEN NEW.project_id IS NULL
    BEGIN SELECT RAISE(ABORT, 'analyses.project_id must not be NULL'); END;
CREATE TRIGGER trg_analyses_project_update BEFORE UPDATE OF project_id ON analyses WHEN NEW.project_id IS NULL
    BEGIN SELECT RAISE(ABORT, 'analyses.project_id must not be NULL'); END;
```

- The `ADD COLUMN` with a `REFERENCES` clause is permitted under `foreign_keys = ON`, because its
  default is NULL. It changes only the schema text, thus its cost does not grow with the row count.
- `sources` holds one row for each source of a project (decision 3). `project_id` is `NOT NULL` with
  `ON DELETE CASCADE`: a source belongs to one project, and it goes with that project. The table has
  no column of a path, because the paths belong to the items.
- `kind` is `local` for each source of this change. The `SourceKind` union holds the value set, not a
  `CHECK` list: SQLite changes a `CHECK` only with a rebuild of the table, and a rebuild of `sources`
  under `foreign_keys = ON` deletes each item by the cascade. The name `Local files` is a constant of
  the kind in the code. It is not a column, because a stored copy of a fixed value can disagree with it.
- `uq_sources_project_kind` keeps one source of each kind for each project, thus at most one Local
  files source. It leads with `project_id`, thus it also serves the foreign-key lookup of the cascade
  from `projects`, and each read of the source of a project. A later kind that a project can hold more
  than once replaces it with a partial unique index `WHERE kind = 'local'` and a plain index on
  `project_id`. An index changes with no rebuild of the table.
- `updated_at` of a source is the time of the last add of an item: the upsert of `addItems` writes it
  (section "Queries and mutations").
- `source_items` holds one row for each item, with the identity group first (`cli/CLAUDE.md`, "Column
  and field ordering"). `id` is a UUIDv7 that the code mints, and the CLI never uses it again. A route
  and the `item` target of `open-directory` name an item by its id, because an entry holds `/`, which
  is a poor key in a URL. `created_at` is the time of the first add of the path to the source, and a
  new add keeps it. `updated_at` is the time of the last write of the row: an add that writes the kind,
  or a relocate that rewrites the path.
- The `CHECK` of `path` accepts the two canonical forms of decision 10, and no root: `/`, a drive root
  `X:\`, and a UNC share root `\\server\share` fail. A root has no base name, thus no entry, and the
  root rule refuses it at each add (decision 3). The `CHECK` reads no disk, thus the case and the
  links stay the work of the real path. A segment that starts with a dot passes, because a migrated
  input can hold one, and the temporary prefix of `relocateAnchors` is one. Probe (bun:sqlite, SQLite
  3.54.0):
  - `/`, `C:\`, `\\srv\share`, `/a/`, `//a`, `/a//b`, `/a/./b`, `/a/.`, `/a/../b`, and `/a/..` fail with
    `SQLITE_CONSTRAINT_CHECK`.
  - `a/b`, the empty string, `c:\a`, `C:\a\`, `C:\a/b`, `C:\a\..\x`, and `C:\a\.` fail the same way.
  - `\\?\C:\a`, `\\.\C:\a`, `C:\a\\b`, `\\srv\\share\x`, `\\srv\share\`, and `C:a` fail the same way.
  - `/a`, `/a/.env`, `/a/..b`, `/a/.../b`, `/a\b`, and `/.inflexa-relocate-{uuid}/y` pass.
  - `C:\a`, `C:\a\b`, `\\srv\share\x`, `C:\.inflexa-relocate-{uuid}\y`, and
    `\\srv\share\.inflexa-relocate-{uuid}\y` pass.
- The `CHECK` of `entry` accepts a relative path of segments joined with `/`: not empty, no `/` at
  the start or at the end, and no empty, `.`, or `..` segment. A segment that starts with a dot passes,
  because a migrated item can have the base name `.env`. Probe: the empty string, `/a`, `a/`, `a//b`,
  `./a`, `a/.`, `a/../b`, `.`, and `..` fail with `SQLITE_CONSTRAINT_CHECK`. `a`, `a/b`, `.env`,
  `a/..b`, `...`, and `a\b` pass.
- `entry_key` is the fold of the entry and then `/`. The fold is
  `entry.normalize("NFC").toUpperCase().toLowerCase()`. The staged tree is on the file system of the
  sources dir, and APFS and NTFS compare names with no regard to case. APFS also compares them with no
  regard to the Unicode normalization. Thus on these file systems, the entries `Data` and `data` name
  one folder of `files/`. The pass of one item then writes into the staged files of the other, and
  removes them. The fold can join two names that a file system keeps apart (`ß` and `ss`): such a pair
  only gets a longer entry.
- The trailing `/` makes each test of the clash rule a prefix test of two keys. The entry `t` is above
  the entry `u`, or equal to it, exactly when the key of `t` is a prefix of the key of `u`.
- SQLite cannot compute the fold, because its `lower()` folds ASCII only, and a `CHECK` cannot call
  code. Thus the schema does not test that `entry_key` is the fold of `entry` (review finding D3, the
  first half, rejected for this reason). One function of `src/lib/` computes it, and it is the only
  writer of the column: `addItems` and migration 14 call it. The `CHECK` tests what SQLite can test:
  the key ends with `/`, and it has one more `/` than the entry, because a fold changes no `/`.
- **The prefix exclusion (review finding D3).** No key of an item of a source, live or tombstone, is a
  prefix of another key of that source. Thus no entry is above another entry, and the key ranges of the staged files of two items
  never overlap. `trg_source_items_entry_insert` holds it at each insert (below,
  "The entry trigger"). `trg_source_items_entry_update` refuses each change of `entry`, `entry_key`, or
  `source_id`, because an entry never changes (decision 3).
- **The tombstone of an item.** A remove sets `removed_at`, the time of the remove, and keeps the row
  (decisions 3 and 5). `removed_at` is NULL for a live item. The item list, the walk, the relocate,
  and the match of a path read live items only. The row stays until the pass of the source deleted the
  records of its entry and marked the profile pending (`deleteTombstones`). Thus a crash after the
  remove leaves a row that the next pass finds (review findings D13, LS3-DB1, and LS3-K2).
  `trg_source_items_tombstone` refuses each later change of `removed_at`, thus a tombstone never
  becomes live again.
- **The entry of a tombstone stays taken.** `uq_source_items_entry`, the entry trigger, and the clash
  rule count each tombstone. Thus no new item takes the entry of a tombstone while its row exists, and
  a pass never publishes a new item into the staged files of a removed one (review findings LS3-T1 and
  LS3-DB2). A new add of the path of a tombstone makes a new row with a new id, and the clash rule
  gives it a new entry: `/a/x` gives `a/x` when the tombstone holds `x`.
- `uq_source_items_path` and the walk index are partial, `WHERE removed_at IS NULL`. Thus a tombstone
  blocks no new item at its path. A query uses a partial index only when its `WHERE` holds
  `removed_at IS NULL`, thus each read of live items states it.
- `idx_source_items_live` holds the keys of the live items only. The item list and its count read it,
  thus a tombstone costs them nothing (review finding DB4). On the source of 18,537 live items with
  100,000 tombstones, a page of 200 took 0.054 ms at offset 0 and 0.39 ms at offset 18,337 on this
  index, and 0.069 ms and 10.6 ms on `uq_source_items_entry`, which holds the tombstones too.
- `idx_source_items_tombstones` holds an entry only for a tombstone. The pass reads the tombstones of
  its source in keyset pages on `(removed_at, id)` (review findings LS3-K6 and LS3-DB8): 0.008 ms when
  the source has none, and 5 pages in 1.5 ms for 5,000 tombstones.
- `uq_source_items_entry` is not partial, thus it also serves the foreign-key lookup of the cascade
  from `sources`. SQLite uses no partial index for that lookup. The delete of the source of 18,537
  items, with their states, took 96 ms. It also serves the item list in the order of the key, each
  probe of the clash rule, and each test of the entry trigger. The primary key `id`, `sqlite_autoindex_source_items_1`, serves each read and each write
  of one item by its id. The table keeps its rowid,
  because a path can be 4,096 bytes. SQLite advises `WITHOUT ROWID` only for a row below about a
  twentieth of a page.
- `idx_source_items_removed_path` finds a file tombstone at a request path of one source.
- `uq_source_items_path` keeps one live item for each real path in a source. Two sources, thus two
  projects, can hold one path. The index leads with `source_id`. One index serves both the exact
  path and the parent range of an add. Relocate and its dry run read the sources and seek the range
  in each source.
- `idx_source_items_walk` gives the items of a source in the order of the walk of a pass (decision 5):
  the byte order of the record keys, the order of `COLLATE "C"`. A folder item gives the keys
  `{entry}/...`, thus its sort key is the entry and then `/`. No entry is above another entry, thus the
  key ranges of two items never overlap, and the order of the sort keys is the order of the records.
  The order of `entry_key` is not that order: `B` comes before `a` in bytes, but after it in folds.
  A folder item never sorts by its bare entry, because the folder `data` would then come before the
  file `data.csv`, and the record `data/x.csv` comes after `data.csv` (review finding D8).
  The pass reads the items in keyset pages of 1000 on this index: 0.14 ms to 0.17 ms for a page, on a
  source of 18,537 items. The index cost step 5 of migration 14 about 70 ms at the largest seed below, before the item id.
- `is_dir` is the kind of the path at its add. Only `addItems` writes it: its upsert writes the kind of
  each add, also for a known path. No pass writes it. When the path of an item is now of the other
  kind, a pass shows `unreachable` for that item and keeps its staged files (decision 5). A new add of
  the path writes the new kind. The migration reads no disk, thus it keeps the `is_dir` of the first
  input at a path in the order of its read (step 5).
- **The folder-keyed layout (C40).** An added folder uses its own base name as the mount name.
  An added file uses the base name of its parent folder as the mount name, then adds `/` and its file
  name to form the entry. Files directly under a POSIX root, drive root, or UNC share root use
  `root` as the base name. A folder uses the key `dir:<path>`. Files use the key `files:<parent>`
  and share a mount name for that key. The distinct keys keep a folder item and individually added
  files in separate mounts.
- A new mount first tries the base name. A clash adds a hyphen and the first eight lowercase
  hexadecimal digits of SHA-256 of the folder key. If that name also clashes, the mount uses a
  hyphen and the last 12 hexadecimal digits of the item ID. Each cut keeps full UTF-8 code points
  and leaves space for the suffix within 255 bytes. A mount clashes when its folded key, including
  the final slash, is a prefix of a stored entry key or an entry key allocated earlier in the
  request. Tombstones reserve their keys until cleanup.
- A file that joins a live mount checks its exact folded entry key. A clash sends that file to
  the mount with the item ID suffix. A file tombstone at the same path also sends the new file
  to the mount with the item ID suffix. Migration 14 uses the same allocation
  rule with a map of mount names for each source.
- `source_states` holds the state of the staged copy of a source. The dev build has its own
  `agent.dev.db` in the data root, the suffix of `server.dev.json`, `sources-dev`, and `postgres-dev`
  (a decision of the user, C34). Thus one database file serves one sources dir and one Postgres, and no
  table has a column of a channel. The state is not a column of `sources`, because the view and the
  start sweep read it, and a pass writes it often. The primary key is `source_id`, thus it serves the
  cascade from `sources` and each read of the state of one source. The table has no identity group,
  thus its columns are the core data and then the foreign key.
- The first pass write makes the row. The view reads the row to find staged sources.
  A block hides a source from the view during refusal cleanup. The same write marks the profile
  pending so the start sweep can find it after a stop. A successful pass clears the block in
  the transaction that records its final state. The item states record the individual refusals.
- `idx_source_states_pending` serves `listPendingProfiles` of the start sweep. It holds an entry only
  while a mark is set, thus the read follows the count of the marks, not the count of the sources:
  0.012 ms for 214 marks in 23,056 rows, on the earlier key `(channel)` (the item seed of section
  "Queries and mutations"). The key `(source_id)` reads the same entries. On the
  earlier seed, with one source for each path, it took 0.17 ms for 3,326 marks in 335,011 rows, against
  8.4 ms for a scan with no index. Only a write of `profile_pending` changes it (`markProfilePending`,
  `markSourceBlocked`, and `clearProfilePending`). `writeSourceState` writes no column of the index.
- `source_reports` holds the report of the last pass of a source (decision 5): the
  counts of the source, and at most 100 paths of each reason of the walk. It holds no state of an item.
- `source_item_states` holds the outcome of the last pass for each item (review
  findings D6 and K6): its state, the rule that refused it, the reason that it is unreachable (review
  finding D14), and the counts that the item list and the
  sidebar show. A pass writes a row for each item, also for an item that staged. Thus a page of items
  reads one row of this table for each item of the page, and never parses a report. Its primary key is
  `item_id`, thus it serves the cascade from `source_items` and the join of the page.
  `state` and its pairs with `rule` and `reason` have a `CHECK`: the table has no child, thus a new
  state needs a rebuild of this table only. The `SourceRule` union holds the value set of `rule`, and
  the `UnreachableReason` union holds the value set of `reason`. The table has no state of a removal:
  the tombstone row is that state, thus no row can say `revoked` of a live item (review finding
  LS3-DB5). An item with no row had no pass, and the item list applies the string rules to it.

  The report is not a column of `source_states`, because the view and the start sweep read that row.
  A report in the row makes each of them read the report too. The earlier seed had a report of 7,079
  bytes in each of 335,011 rows. There `listPendingProfiles` took 47.9 ms with the report in
  `source_states` (a scan of 2.8 GB). It took 0.17 ms with the report in its own table.
- The foreign key of `source_reports` names the row of `source_states` of the same source.
  Thus a report exists only beside its state, and the delete of a source deletes its states and then
  their reports by the cascade. `json_valid` refuses a report that is not JSON. The table keeps its
  rowid, because a report of more than 7 KB is above a twentieth of a page. Probe: a report `{counts`,
  a NULL report, and a report with no row of `source_states` fail with
  `SQLITE_CONSTRAINT_CHECK`, `SQLITE_CONSTRAINT_NOTNULL`, and `SQLITE_CONSTRAINT_FOREIGNKEY`. The
  delete of a project with a source, an item, a state, and a report leaves no row of any of them.
- `legacy_input_moves` marks each analysis whose old `data/inputs` tree can still be in its workspace.
  The `INSERT ... SELECT` marks each analysis that exists at the migration, in one statement. The
  legacy move deletes the row of an analysis by its primary key after it moves the tree. It also
  deletes the row when it finds the marker of the analysis and no tree (decision 2). An analysis made
  after the migration gets no mark, because nothing stages into `data/inputs` (decision 5). A delete of an analysis deletes its
  mark by the cascade. A mark whose anchor row is gone stays until the anchor row comes back or a prune
  deletes the analysis. The reads of the legacy move and the sibling read leave out such an analysis by
  their join to `anchors`.
- `idx_analyses_project_activity` serves the foreign-key lookup of `analyses.project_id` and the
  sibling read of the view with no temporary B-tree.
- The triggers can come before the backfill, because the backfill writes only values that are not NULL.

### The runner

`Migration` gains `run?: (db: Database) => void`. `runMigrations` calls it after `up`, in the same
transaction, and a throw rolls back both. `run` uses only its `db` argument: `db()`, `tryMutation`, and
`withTransaction` recurse, because the connection is set only after the migrations
(`cli/src/db/primary.ts:26-28`). Today the runner reads the version once, outside each transaction
(`cli/src/db/primary_migrations.ts:555`), thus two processes that start together both run a
migration, and the second fails on the duplicate column.

**The server migrates before it binds.** `db()` is lazy, and `runServe` binds before any database call
(`cli/src/server/serve.ts:122`). Thus the copy, the lock wait, and the migration would run on the event
loop of a server that answers, and each route and `server stop` would wait. `runServe` calls `db()`
before `listen`. A failure stops the start with the message of `migration_failed`, before the bind and
the discovery file. A client waits 30 s for a server that it starts (`SERVER_START_WAIT_MS`,
`cli/src/client/server.ts:44`). Thus the lock wait of step 2 is at most 20 s, and 10 s stay for the
start of the process and the bind. The process that holds the lock copies 361 MB in about 1.0 s. It
migrates the largest seed of section "Why the order is correct under foreign keys" in about 2.9 s. When the copy and the migration take more than 30 s, the server still ends
them and serves, and the client reports the log of the server.

`runMigrations` does these steps:

1. Read the version. When no migration is pending, return. The version only grows, thus this read
   outside the lock never skips a pending migration, and a start with a current database takes no lock
   and writes no file.
2. Take the instance lock `db-migrate` (`acquireInstanceLock`, `cli/src/lib/lock.ts:354`). That
   function does not wait: while a live process holds the key, it gives `{ acquired: false, holderPid }`
   at once (`:374-378`, `:394-396`). The runner is synchronous (`db()`, `cli/src/db/primary.ts:10-30`), thus it
   tries again each 100 ms with `Bun.sleepSync`, for at most 20 s. Then it gives `migration_failed`
   with a message that names the pid of the holder and tells the person to start again after that
   process ends, for example `process 4242 migrates agent.db; start inflexa again after it ends`. A
   start after the holder ends finds version 14 and takes no lock, or takes the lock when the holder
   failed. A copy and a migration of a database above about 2 GB can take more than 20 s on a slow
   disk. Then the second process of such a start fails with this message.
   The bound stays, because it must stay below the 30 s of the client. A holder that died loses the
   key at the next try, because the lock reclaims a dead holder (`:380-393`). The lock folder is under the default data
   root (`cli/src/lib/env.ts:700`), thus two data roots on one machine also wait for each other, for at
   most the time of one migration.
3. Read the version again, under the lock.
4. When the version is from 1 to 13, and the lock file names this process, delete each file of the
   data root whose name is `agent.db.pre-14.{uuid}.partial`. Log each one at the level `warn` with its
   path and size. `instanceLockHolder("db-migrate")` (`cli/src/lib/lock.ts:414`) gives the pid that the
   lock file names. A crash or a kill during an earlier copy leaves such a file, as large as the
   database. On a full disk, it makes each later copy fail. The lock fails open on a
   lock folder that it cannot write (`cli/src/lib/lock.ts:362-366`, `:397-400`), and then the lock file
   does not name this process. The runner then deletes no file, because another process can write its
   own partial file at that time.
5. When the version is from 1 to 13, copy the database. `VACUUM INTO ?` writes to the bound path
   `{data root}/agent.db.pre-14.{randomUUIDv7()}.partial`, never an interpolated string, because a data
   root can hold a quote. Then the runner opens the partial file read-only and reads `MAX(version)` of
   its `_migrations`. Below 14, `renameSync` moves it to `{data root}/agent.db.pre-14`, which replaces
   the copy of an earlier attempt that failed later. Else the runner removes the partial file and keeps
   the copy that exists: only a lock that failed open lets another process commit version 14 between
   step 3 and the copy, and a copy at version 14 is no rollback. The read of the version took 0.25 ms to
   0.39 ms. `VACUUM INTO` refuses a target that exists and is not empty, thus the random name also keeps
   the partial file of a crash from blocking the next attempt. A new database (version 0) holds no data
   and gets no copy. The runner takes the file from `db.filename`, and an in-memory database gets no
   copy.
6. When the copy fails (`SQLITE_FULL` on a full disk, or any other error), remove the partial file,
   and give `migration_failed` with no migration applied. The message names the path and the free
   space that the copy needs: the size of `agent.db` plus `agent.db-wal`. That sum bounds the copy,
   because `VACUUM INTO` writes only the pages in use. A full disk refuses the upgrade, and never only
   warns (a decision of the user).
7. For each pending migration: `BEGIN IMMEDIATE`, read the version again and skip a version that the
   ledger holds, run `up`, run `run`, record the version, and commit. The lock can fail open, thus this
   read is the second guard that applies each migration once.
8. Release the lock, also after a failure.

`VACUUM INTO` takes a read transaction only. In WAL mode a writer of another process continues
during the copy, and a write after the snapshot of the copy is not in the copy.

The code step of migration 14 does these steps in order:

1. Read the homes in one statement: the distinct anchors of the analyses whose `project_id` is NULL or
   names no project row, with a `LEFT JOIN` of `anchors` for `cached_path`.
2. Read the names of `projects` once, in one statement, into a set of the taken names. For each home,
   the code mints the id `randomUUIDv7()` and makes the name with the name rule of decision 1. The rule
   lives in `src/lib/`, because `src/db/` imports no module. The rule applies to the base name of
   `cached_path`, in the form of that path (decision 10). It applies to the empty string when the anchor
   row is gone. Its order: remove the characters, cut to 248 code points, trim, then `Project` when
   nothing is left. Thus a cut never leaves a trailing space. When the set holds the name, the code
   adds ` ({n})` with the least free `n` from 2. Then it adds the name to the set. The `anchor_id` is the
   anchor, or NULL when the anchor row is gone. One statement inserts each project:

   ```sql
   INSERT INTO projects (id, created_at, updated_at, name, description, tags, anchor_id)
   SELECT r.value ->> 'id', ?1, ?1, r.value ->> 'name', NULL, '', r.value ->> 'anchorId' FROM json_each(?2) r;
   ```
3. One statement moves the analyses of each home into its project:

   ```sql
   UPDATE analyses SET project_id = h.value ->> 'id' FROM json_each(?1) h
   WHERE analyses.anchor_id = h.value ->> 'home'
     AND (analyses.project_id IS NULL OR NOT EXISTS (SELECT 1 FROM projects p WHERE p.id = analyses.project_id));
   ```
4. One statement gives a home to each project with no home, when each of these is true:
   - The analyses of the project are all in one anchor.
   - That anchor has a row and no folder project.
   - That anchor holds no analysis of another project.

   ```sql
   UPDATE projects SET updated_at = ?1, anchor_id = h.anchor_id
   FROM (SELECT project_id, MIN(anchor_id) AS anchor_id FROM analyses
         GROUP BY project_id HAVING COUNT(DISTINCT anchor_id) = 1) h
   WHERE projects.id = h.project_id
     AND projects.anchor_id IS NULL
     AND EXISTS (SELECT 1 FROM anchors n WHERE n.id = h.anchor_id)
     AND NOT EXISTS (SELECT 1 FROM projects p2 WHERE p2.anchor_id = h.anchor_id)
     AND NOT EXISTS (SELECT 1 FROM analyses o WHERE o.anchor_id = h.anchor_id AND o.project_id <> h.project_id);
   ```

   Two projects cannot get one anchor, because each of them would hold each analysis of that anchor.
5. Read the inputs in one statement, in the order of the `created_at` of their analysis and then of
   their rowid. The read streams, thus the memory holds the items of the sources, not each input:

   ```sql
   SELECT i.path, i.is_dir, i.analysis_id, i.anchor_id, n.cached_path, a.project_id, a.created_at
   FROM analysis_inputs i JOIN analyses a ON a.id = i.analysis_id LEFT JOIN anchors n ON n.id = i.anchor_id
   ORDER BY a.created_at, i.rowid;
   ```

   Resolve the absolute path of each input with `canonicalPath` (decision 10), which reads no disk. An
   anchored input resolves against `cached_path`, with `path.posix` or `path.win32` by the form of
   `cached_path`. An input with no anchor resolves alone, in its own form. Skip, count, and log at the
   level `warn`:
   - an anchored input whose anchor row is gone, or whose `cached_path` is in neither form
   - an input with no anchor whose path is in neither form, for example a raw `.`
   - an input that resolves to a root (`/`, `X:\`, or `\\server\share`). A root has no base name, thus
     no entry, and the root rule refuses it at each add (decision 3).

   An anchored `.` resolves to the folder of its anchor, and it becomes an item. Each other input
   becomes an item. The migration applies no source rule, because the rules compare the identity
   `(st_dev, st_ino)` of a folder on the disk (decision 3). The first pass applies each rule, and writes
   the state of a refused item into its report. Before that pass, the item list applies the string
   rules of decision 3 to the stored path.

   The first resolved input of a project gives it a Local files source. Each distinct path gives
   the source an item. The code allocates its folder-keyed entry before it adds the item to the
   batch. Each batch holds up to 1000 items and writes new sources before their items.
   The code uses the first input at the path for the item kind and the analysis creation time.
   The migration writes no source state or report.

6. Test the prefix exclusion over each item in one statement, then make the entry trigger (below). By
   the interval rule below, an overlap shows between two keys that are next to each other in the order
   of a source. A row is an error of the clash rule in the code, thus the code step throws, and the
   migration rolls back:

   ```sql
   SELECT 1 FROM (SELECT entry_key AS k, lead(entry_key) OVER (PARTITION BY source_id ORDER BY entry_key) AS n
                  FROM source_items)
   WHERE substr(n, 1, length(k)) = k LIMIT 1;
   ```

   The statement scans the covering `uq_source_items_entry` once: 70 ms to 72 ms for 223,771 items.
7. Run `DROP TABLE analysis_inputs`.

**The entry trigger.** Each insert into `source_items` after migration 14 runs this trigger:

```sql
CREATE TRIGGER trg_source_items_entry_insert BEFORE INSERT ON source_items
WHEN (
  EXISTS (SELECT 1 FROM source_items e
        WHERE e.source_id = NEW.source_id
        AND (e.path <> NEW.path OR e.removed_at IS NOT NULL OR NEW.removed_at IS NOT NULL)
        AND e.entry_key >= NEW.entry_key
        AND e.entry_key < substr(NEW.entry_key, 1, length(NEW.entry_key) - 1) || '0')
  OR substr(NEW.entry_key, 1, length((SELECT e.entry_key FROM source_items e
        WHERE e.source_id = NEW.source_id AND e.entry_key <= NEW.entry_key
        AND (e.path <> NEW.path OR e.removed_at IS NOT NULL OR NEW.removed_at IS NOT NULL)
        ORDER BY e.entry_key DESC LIMIT 1)))
     = (SELECT e.entry_key FROM source_items e
        WHERE e.source_id = NEW.source_id AND e.entry_key <= NEW.entry_key
        AND (e.path <> NEW.path OR e.removed_at IS NOT NULL OR NEW.removed_at IS NOT NULL)
        ORDER BY e.entry_key DESC LIMIT 1))
BEGIN SELECT RAISE(ABORT, 'source_items.entry overlaps an entry of its source'); END;
```

- The first test finds a key that starts with the new key: a range of `uq_source_items_entry`,
  from the key up to the key with `0` in place of its last `/`. It uses no `LIKE` and no `GLOB`, thus a
  `%`, `_`, `*`, or `[` of a name is only a character.
- The second test finds a key that is a prefix of the new key. It reads one row: the greatest key of
  the source at or below the new key, a backward seek of the same index.
- One row is enough because of the interval rule. The strings that start with a prefix `p` are one
  range in the binary order, and that range starts at `p`. Thus a key between `p` and a string that
  starts with `p` also starts with `p`. When a key `p` of the source is a prefix of the new key, a key
  between them starts with `p`. The trigger refused that key at its insert. Thus `p` is the greatest
  key at or below the new key.
- The tests count each tombstone, thus no new item takes the entry of a tombstone.
- The trigger runs at each insert, also the insert of a tombstone (review finding DB6). The clause
  `e.path <> NEW.path OR e.removed_at IS NOT NULL OR NEW.removed_at IS NOT NULL` leaves out only the
  live row of the path of a live insert, because a `BEFORE INSERT` trigger runs before the upsert of
  `addItems` finds that row. That row carries its stored key, and the upsert changes only its kind.
- An update cannot break the exclusion: `trg_source_items_entry_update` refuses each change of a key
  or of the source, and the relocate and the remove change only `path`, `removed_at`, and
  `updated_at`. Thus the insert trigger guards the whole invariant.
- Probe (bun:sqlite, on the item seed): the entries `0/counts.csv/deeper` and `0` fail with
  `SQLITE_CONSTRAINT_TRIGGER` in a source that holds `0/counts.csv`, and the entry `zz-free` passes.
  With the tests that count tombstones, an insert takes 5.3 µs on that source, the trigger included.
  A re-add of the path of a tombstone with its entry fails with `SQLITE_CONSTRAINT_TRIGGER`, and with a
  new entry it passes.
  An `UPDATE` of `entry_key` fails with `SQLITE_CONSTRAINT_TRIGGER` and `source_items.entry never
  changes`.
- Migration 14 makes the trigger after its inserts, in step 6. With the trigger in the DDL, the
  migration took 7,486 ms to 8,853 ms at the largest seed, above the busy timeout. A statement with a
  trigger that can abort writes a statement journal, and `temp_store` puts it in a temporary file. With
  `temp_store = MEMORY`, the same migration took 3,584 ms. The trigger itself costs about 2 µs for each
  insert: 5,000 inserts into the source of 18,537 items took 4.6 µs each with it, and 2.3 µs without
  it. Thus step 6 tests the backfill in one statement, and the trigger guards each later insert.

The migration does not call `uniqueProjectName`, because step 2 reads the taken names once. The routes
still call it. It reads the taken names in one statement: `SELECT name FROM projects WHERE name = $b OR
(name >= $b || ' (' AND name < $b || ' )')`. The plan is `MULTI-INDEX OR` on
`sqlite_autoindex_projects_2`, with a range on the second arm. A `GLOB` or `LIKE` form is wrong, because
a folder name can hold `*`, `?`, `[`, `%`, or `_`.

**The statements of the code step.** Steps 2, 3, and 5 use `json_each`. Step 5 retains source
paths and entry keys across batches and holds up to 1000 item rows for each insert. It inserts
new sources in a separate statement before the item batch that refers to them.

### Why the order is correct under foreign keys

- The `INSERT` into `legacy_input_moves` reads `analyses`, thus each mark has its parent.
- Steps 1 to 4 come before step 5, because step 5 reads `analyses.project_id`, and only step 3 makes it
  valid.
- Step 2 inserts each project row before step 3 writes the child reference, thus the `UPDATE` finds
  each parent. The SQLite foreign keys are immediate, thus the order matters inside the transaction too.
- Step 2 writes `anchor_id` NULL for a home whose anchor row is gone. Step 4 gives a home only to an
  anchor that has a row (the `EXISTS` on `anchors`), because a value would fail the foreign key of
  `projects.anchor_id`. Such a row exists only after an edit with the foreign keys off. The prototype
  of step 4 without that `EXISTS` failed with `SQLITE_CONSTRAINT_FOREIGNKEY` on a project whose only
  anchor row was gone.
- Step 5 reads the project of each input from `analyses`, thus the source of each project has its
  parent. It inserts each `sources` row before the first item of that source.
- Each resolved path has a canonical form that is not a root, thus the `CHECK` of `source_items.path`
  refuses none. Each entry is a tail of such a path, or a base name with ` ({n})`. Thus each entry has
  no empty, `.`, or `..` segment, and the `CHECK` of `entry` refuses none.
- Step 6 makes the entry trigger after the last insert of an item, thus no insert of the backfill runs
  it, and step 6 tests the backfill instead.
- Step 7 drops `analysis_inputs` last. No table refers to it, thus the drop deletes no other row.
- `analyses` is never rebuilt. Thus no cascade reaches its children.

Lock and duration: SQLite takes the write lock of the whole database for the transaction. A reader in
WAL mode keeps its snapshot. A writer in a different process waits up to `busy_timeout` 5000 ms
(`cli/src/db/primary.ts:19`). The copy before it holds a read transaction only.

The copy reads no table of the new schema, thus its earlier measurement holds. With bun 1.4.4, SQLite
3.54.0, WAL, APFS, and a warm page cache, the copy took 42 ms to 44 ms for 7.6 MB. It took 208 ms to
222 ms for 66 MB, and 1,004 ms to 1,018 ms for 361 MB. The copy includes the read of the version of the
partial file.

With Bun 1.4.4 and SQLite 3.54.0 in WAL mode, migration 14 took the write lock for 1.659 s to
1.715 s across three runs. Each run started at version 13 with 223,771 inputs and made 23,056
sources. The time includes the DDL, the backfill, the version record, and the commit in one
`BEGIN IMMEDIATE` transaction. The old index order took 1.617 s to 1.649 s on the same seed.
The copy took 47.9 ms to 51.0 ms with the current migration and held a read lock. The copy held
version 13, and the foreign key check after the migration found zero errors.

The historical measurements below used the entry rule before C40. These seeds start at version 13,
from the migrations of the repository, and hold hand edits:

- analyses whose anchor row or project row is gone
- raw and anchored `.` inputs, a raw path with a trailing `/`, an anchored path with `..`, and a raw `/`
- 1 % of the anchors in the win32 form, with anchored and raw win32 inputs
- the base name `counts.csv` under 5,000 folders, and the folder name `DATA` under 200 folders
- one project of 10 % of the analyses, and one project of 200 paths

Each time is the range of 3 runs, from the start of the transaction to its commit. That is the time of the
write lock.

| Analyses (no project) | Inputs | `agent.db` | Migration 14 |
| --- | --- | --- | --- |
| 2,000 (1,169) | 6,376 | 2.4 MB | 52.6 ms to 64.4 ms |
| 20,000 (11,949) | 62,587 | 23 MB | 545 ms to 549 ms |
| 100,000 (59,820) | 311,840 | 114 MB | 2,855 ms to 2,943 ms |

At the largest size the migration:

- made 19,072 folder projects
- made 23,056 sources and 223,771 items. The largest source holds 18,537 items.
- skipped 2,572 inputs: anchors whose row was gone, raw `.` inputs, and raw `/` inputs
- gave the expected entries in the samples: `y/counts.csv` after `counts.csv`, `run178/DATA` after
  `DATA`, and `x.csv` for `C:\Users\u\w16800\data\x.csv`

`PRAGMA foreign_key_check` after the migration gives only the `analyses` rows whose anchor row the seed
removed, thus the migration adds no violation. The write lock of at most 2.95 s at the largest size is
under the busy timeout of a writer. The times at the largest size:

- the DDL and the marks: 466 ms to 472 ms
- the code step, steps 1 to 7: 2,088 ms to 2,102 ms. Step 6 alone took 69 ms to 75 ms on the migrated
  database.
- the peak RSS: 343 MB to 348 MB

`idx_source_items_live` adds one entry to each insert of an item. With the line of that index removed from
the DDL, the migration took 2,697 ms to 2,718 ms, thus the index costs 150 ms to 230 ms of the lock, about
6 %. Its pages are 12.6 MB of the 248 MB database. The create of that index on the migrated table took 124 ms
to 135 ms, the cost of a build of it with no insert.

The repository has no down migrations (`cli/src/db/util.ts:87`).

### Queries and mutations

Each read-then-write transaction is `IMMEDIATE`, because a deferred transaction
(`cli/src/db/util.ts:37`) that reads and then writes fails with `SQLITE_BUSY_SNAPSHOT` in WAL mode. The
busy timeout does not apply to that failure.

Each time below is the median of 21 runs with a warm page cache. Some times come from a form of a
statement before its last change, and the row names that form. The implementation lane measures each
final statement of this section in the build, with `EXPLAIN QUERY PLAN` and the time on the item seed
with 100,000 tombstones in its largest source (review finding DB7). Two databases give the times:

- **The item seed.** Migration 14 made it from the largest seed above. Each of its 23,056 sources has
  a `production` row of `source_states` (1 % pending), and a report of 14,326 bytes. The report holds
  the counts and 100 skipped paths, and the states of 100 items of an earlier shape, which only makes
  it larger. Its largest source holds 18,537 items, each with a `production` row of
  `source_item_states`.
  Each row that reads `sources`, `source_items`, `source_states`, or `source_reports` ran on it. These
  tables had a `channel` key column then, and the rows read one channel. Without that column, each read
  takes the same search of the same index on one column less, thus the times hold.
- **The earlier seed** of 100,008 analyses, with one project of 10,008 analyses. The other rows read
  only tables that the item model does not change, thus their earlier times hold.

The plans are the same with and without `ANALYZE`.

| Function | Change | Access path |
| --- | --- | --- |
| `insertAnalysis` (`cli/src/db/primary_mutation.ts:84-91`) | `projectId` becomes `string`. One `IMMEDIATE` transaction. With a named project, it reads `SELECT 1 FROM projects WHERE id = ?` first, and gives the ok value `null` when no row exists. The route maps that value to `not_found`. The write lock of the transaction makes the read a guard: no other connection can delete the project before the commit. With no named project: the project of the anchor, else `uniqueProjectName`, then the insert of a new project. With source paths, it then runs the body of `addItems` inside its own transaction, not a second copy of the statements. Then the insert of the analysis. A foreign-key error that remains comes from the anchor (a prune between the anchor write and this transaction). It rolls back the project, the source, and the items, and stays a `constraint_violation` of kind `foreign_key` (`cli/src/db/util.ts:63-85`), never `not_found` | primary key of `projects`, `uq_projects_anchor`, `sqlite_autoindex_projects_2`, then the paths of `addItems` |
| `updateAnalysisProject` (`:97-104`) | `projectId` becomes `string`. One `IMMEDIATE` transaction: the same read of the project row, then the `UPDATE`. It gives `null` when the project row is gone, else the rows changed (0 when the analysis is gone) | primary keys |
| `deleteProject` (`:157-172`) | One transaction: `DELETE FROM sources WHERE project_id = ?1 RETURNING id`, then `DELETE FROM projects WHERE id = ?1`. The items, the state rows, and the reports go by the cascade. The foreign key of `analyses.project_id` is the guard: its refusal rolls back the two deletes, and maps to `project_not_empty`. No read comes first. After the commit, the caller queues the cleanup of each returned id (decision 4) | `uq_sources_project_kind`, then the cascade on `idx_source_items_source`, the primary key of `source_item_states`, the primary key of `source_states` and on `sqlite_autoindex_source_reports_1`. The delete of the source of 18,537 items, with its cascade and the item states: 96 ms |
| `updateAnchorCachedPath` (`:61-65`) | No change: it writes only the anchor row. A passive heal rewrites no item path, because a new folder at the old path can hold the items of another project (decision 4) | PK of `anchors` |
| `relocateAnchors(relocations, fromPrefix, toPrefix)` | One `IMMEDIATE` transaction for the anchors, moved items, and tombstones. Each page of surviving items decides which rows keep their entries. Each page of replacements uses the add rule. The result gives the counts and the ids, source ids, and entries of duplicate-path merges. | See “The relocate of the items” below. |
| `getProjectOfAnchor` (new) | `SELECT ... FROM projects WHERE anchor_id = ?` | `uq_projects_anchor` |
| `listAnchorPathsOfProject` (new) | `SELECT DISTINCT n.cached_path FROM analyses a JOIN anchors n ON n.id = a.anchor_id WHERE a.project_id = ?`. An analysis whose anchor row is gone gives no path | a range on `idx_analyses_project_activity`, a read of each analysis row for `anchor_id`, a probe of the primary key of `anchors`, and a temporary B-tree for `DISTINCT` that holds at most one row for each analysis of the project. 10,008 analyses over 9,995 anchors: 6.9 ms. 2 anchors: 0.01 ms. The `IN (SELECT anchor_id ...)` form took 5.8 ms, but it gives a path once for each anchor, and two anchors can hold one `cached_path`, which has no `UNIQUE` |
| `addItems(projectId, refs)` | A nonempty add uses three statements in one `IMMEDIATE` transaction. It upserts the source, probes the items and mount names, then upserts the items. | `uq_sources_project_kind`, exact and range seeks on `uq_source_items_path`, and exact and prefix-range seeks on `uq_source_items_entry`. |
| `removeItem(projectId, itemId, at)` (new) | `UPDATE source_items SET updated_at = ?3, removed_at = ?3 WHERE id = ?2 AND removed_at IS NULL AND source_id IN (SELECT id FROM sources WHERE project_id = ?1) RETURNING id, path, entry`, one statement under the lock of the project (decisions 3 and 5). No row means 404, also for a tombstone and for an item of another project. The row stays as a tombstone. The source stays, also with no live item | `sqlite_autoindex_source_items_1`, and the subquery on `uq_sources_project_kind`: 0.023 ms, measured with a second statement that this form no longer has |
| `listTombstones(sourceId, after, limit)` (new, the pass) | `SELECT id, entry, entry_key, removed_at FROM source_items WHERE source_id = ?1 AND removed_at IS NOT NULL AND (removed_at, id) > (?2, ?3) ORDER BY removed_at, id LIMIT ?4`, in keyset pages of 1000, the oldest remove first. The pass gives the `removed_at` and the `id` of the last row of a page to the next page, and `(0, '')` to the first | a range on `idx_source_items_tombstones`, with no temporary B-tree: 0.008 ms when the source has none, and 5 pages in 1.5 ms for 5,000 tombstones |
| `deleteTombstones(itemIds)` (new, the pass) | `DELETE FROM source_items WHERE id IN (SELECT value FROM json_each(?1)) AND removed_at IS NOT NULL AND EXISTS (SELECT 1 FROM source_states st WHERE st.source_id = source_items.source_id AND st.profile_pending = 1)`: one statement for each page of `listTombstones` that the pass completed (review finding DB8). The pass calls it after it deleted the records of the entries of the page and after `markProfilePending` (review findings LS3-DB1 and LS3-K2). The `EXISTS` holds the order of the mark in the statement: with no mark, the delete changes no row, and the tombstones stay for the next pass. SQLite cannot test the records, because they are in Postgres. The state rows of the items go by the cascade | `sqlite_autoindex_source_items_1` for each id, and the primary key of `source_states`: 7.2 ms for a page of 1000, with the cascade |
| `listItems(projectId, { limit, offset })` (new, the item list) | `SELECT i.id, i.created_at, i.path, i.entry, i.is_dir, t.state, t.rule, t.reason, t.staged_files, t.staged_bytes, t.skipped_files, t.refused_files FROM (SELECT rowid AS r, entry_key FROM source_items WHERE source_id = (SELECT id FROM sources WHERE project_id = ?1 AND kind = 'local') AND removed_at IS NULL ORDER BY entry_key LIMIT ?2 OFFSET ?3) pg JOIN source_items i ON i.rowid = pg.r LEFT JOIN source_item_states t ON t.item_id = i.id ORDER BY pg.entry_key`. The limit is the `perPage` of the lists of the local server, at most 200 (review finding K5). The subquery skips the offset on the covering index, and the page joins only its own rows. The total: `SELECT COUNT(*) FROM source_items WHERE source_id = (SELECT id FROM sources WHERE project_id = ?1 AND kind = 'local') AND removed_at IS NULL`. The page reads live items only. The state columns are NULL when the item had no pass | a co-routine on `idx_source_items_live`, then the rowid of `source_items` and the primary key of `source_item_states` for each row of the page, with no temporary B-tree. A page of 200 of 18,537 items, each with a state row: 0.09 ms at offset 0, and 0.44 ms at offset 18,337, on `uq_source_items_entry` with no tombstone. With 100,000 tombstones, the page with no state join took 0.054 ms and 0.39 ms on `idx_source_items_live`. The form that joins before the offset took 8.5 ms at offset 18,337. The total: 0.26 ms. The earlier form, which read the states from the report, parsed the whole report for each page (review finding D6) |
| `listItemsOfSource(sourceId, afterKey, limit)` (new, the pass) | `SELECT id, path, entry, is_dir, iif(is_dir, entry \|\| '/', entry) AS walk_key FROM source_items WHERE source_id = ?1 AND removed_at IS NULL AND iif(is_dir, entry \|\| '/', entry) > ?2 ORDER BY iif(is_dir, entry \|\| '/', entry) LIMIT ?3`, in keyset pages of 1000. The pass gives the last `walk_key` of a page as `?2` of the next page. The expression must be the text of the index, else the planner does not use the index | a range on `idx_source_items_walk`, with no temporary B-tree: 0.14 ms to 0.17 ms for a page of 1000. The walk reads live items only |
| `getProjectSource(projectId)` (new, the source of a project) | `SELECT s.id, s.created_at, s.updated_at, s.kind, (SELECT COUNT(*) FROM source_items i WHERE i.source_id = s.id AND i.removed_at IS NULL) AS item_count, st.staged_bytes, st.profile_pending, json_extract(r.report, '$.counts') AS counts FROM sources s LEFT JOIN source_states st ON st.source_id = s.id LEFT JOIN source_reports r ON r.source_id = s.id WHERE s.project_id = ?1 AND s.kind = 'local'`. `null` when the project has no source yet. The detail of the source, its refresh, and the open of a chat read it | `uq_sources_project_kind`, the primary key of `source_states`, `sqlite_autoindex_source_reports_1`, and a count of the live items on a partial index: 0.26 ms to 0.37 ms for 18,537 items |
| `listViewSources(projectId)` (new, the view) | `SELECT s.id, s.kind FROM sources s JOIN source_states st ON st.source_id = s.id WHERE s.project_id = ?1 AND st.blocked = 0 AND NOT EXISTS (SELECT 1 FROM source_items t WHERE t.source_id = s.id AND t.removed_at IS NOT NULL) ORDER BY s.id`: one row for each source of the project with an unblocked state row and no tombstone (review finding T2). A remove writes the tombstone before it moves the staged files, and the pass deletes the tombstone only after it moved them and deleted the records. Thus a move that failed leaves no source root that a read or a mount can reach. This change makes at most one source. A source with no state row had no pass, and is not in the view. The name of each row is the constant of its kind. No `stat` | `uq_sources_project_kind`, the primary key of `source_states`, and one probe of the covering `idx_source_items_tombstones` for the source, which stops at its first row. The source of 18,537 live items and 100,000 tombstones: 0.0028 ms, against 0.0021 ms before the probe. With no tombstone: 0.0021 ms |
| `getViewSource(sourceId)` (new, the view of a source scope) | `SELECT s.id, s.kind, s.project_id FROM sources s JOIN source_states st ON st.source_id = s.id WHERE s.id = ?1 AND st.blocked = 0 AND NOT EXISTS (SELECT 1 FROM source_items t WHERE t.source_id = s.id AND t.removed_at IS NOT NULL)`, with the same tests of the block and the tombstones as `listViewSources` (review finding T2). `null` means that the port rejects | the primary key of `source_states`, `sqlite_autoindex_sources_1`, and one probe of the covering `idx_source_items_tombstones`: 0.0025 ms with 100,000 tombstones in the source, against 0.0018 ms before the probe |
| `getSourceState(sourceId)` (new, the start of a pass) | `SELECT st.staged_bytes, st.profile_pending, r.report, st.blocked FROM source_states st LEFT JOIN source_reports r ON r.source_id = st.source_id WHERE st.source_id = ?1`. The result gives the block as a boolean. `null` means the first pass | the primary key of `source_states`, `sqlite_autoindex_source_reports_1`: 0.006 ms |
| `getSourceReport(sourceId)` (new, the detail of one source) | `SELECT report FROM source_reports WHERE source_id = ?1`: the whole report, with its counts and its paths. `null` means no report | `sqlite_autoindex_source_reports_1`, then the row by its rowid: 0.005 ms for a report of 14,326 bytes |
| `markProfilePending(sourceId)` (new, the pass) | `INSERT INTO source_states (profile_pending, source_id) SELECT 1, id FROM sources WHERE id = ?1 ON CONFLICT (source_id) DO UPDATE SET profile_pending = 1`. The pass calls it before its first change of a record or a staged file, and before the delete of a tombstone (decision 5), thus a stop after a change keeps the mark. 0 changes means that the source row is gone, and the pass stops | covering `sqlite_autoindex_sources_1`, the primary key of `source_states`, and the entry of `idx_source_states_pending`: 0.017 ms with the commit |
| `markSourceBlocked(sourceId)` | One upsert sets `profile_pending = 1` and `blocked = 1` when the source exists. | The source primary key, the state primary key, and `idx_source_states_pending`. |
| `writeSourceState(sourceId, state)` (new, the pass) | The last write of a pass, in one transaction: an upsert of the state row, `INSERT INTO source_states (staged_bytes, blocked, source_id) SELECT $stagedBytes, $blocked, id FROM sources WHERE id = $sourceId ON CONFLICT (source_id) DO UPDATE SET staged_bytes = excluded.staged_bytes, blocked = excluded.blocked`. The bound value is 1 when the caller gives `blocked: true`, and 0 otherwise. Then an upsert of the report, `INSERT INTO source_reports (report, source_id) SELECT $report, source_id FROM source_states WHERE source_id = $sourceId ON CONFLICT (source_id) DO UPDATE SET report = excluded.report`. Then one upsert of the item states for each chunk of 1000 items (below, "The states of the items"). `items` is an `Iterable`, and the write holds one chunk at a time, thus the pass can stream the outcomes from a spool file. A throw of the iterable rolls back the transaction and gives `mutation_failed`. The statements bind named values, the form of `primary_query.ts` (`{ $ref }`), thus no value depends on a position. It does not write `profile_pending`: the mark comes before the first change, and only `clearProfilePending` clears it. 0 changes of the first upsert means that the source row is gone, and then the others write no row | covering `sqlite_autoindex_sources_1`, the primary key of `source_states`, `sqlite_autoindex_source_reports_1`: 0.016 ms with the commit and a report of 14,326 bytes, with no item. The item states of the source of 18,537 items: 75 ms for the first write, 51 ms for a pass that changes no state, and about 53 ms for a pass that changes 100 |
| `clearProfilePending(sourceId)` (new) | `UPDATE source_states SET profile_pending = 0 WHERE source_id = ?` | the primary key, and the entry of `idx_source_states_pending`: 0.005 ms with the commit |
| `getSource(sourceId)` (new, the start of a pass) | `SELECT id, kind, project_id FROM sources WHERE id = ?`, with no state. `null` means that the delete of its project deleted the row, and the pass writes nothing | `sqlite_autoindex_sources_1`: 0.001 ms |
| `countItemsUnder(prefix)` (the dry run of a relocate) | One statement reads the sources and counts the live items on a true path boundary. The caller refuses a root, a prefix that is not canonical, and a pair of prefixes of different forms. | A scan of the source keys and a range seek on `uq_source_items_path` for each source. The median for 223,771 matching items was 21.14 ms. The path-first index took 13.85 ms on this query. |
| `getProjectWithCount(ref)` (new, each route that names a project) | `SELECT ..., (SELECT COUNT(*) FROM analyses WHERE analyses.project_id = projects.id) FROM projects WHERE id = $ref OR name = $ref ORDER BY (id = $ref) DESC LIMIT 1`: the id first, then the name | a MULTI-INDEX OR on the PK and `sqlite_autoindex_projects_2`: 0.005 ms. The count reads `idx_analyses_project_activity`: 0.13 ms at 10,008 analyses |
| `listSourceIds(ids)` (new, the sweep) | `SELECT id FROM sources WHERE id IN (SELECT value FROM json_each(?1))`, for each chunk of 500 candidate ids | `sqlite_autoindex_sources_1`: 0.15 ms for 500 ids |
| `listPendingProfiles()` (new, the sweep) | `SELECT source_id FROM source_states WHERE profile_pending = 1` | a scan of the partial `idx_source_states_pending`: 0.012 ms for 214 marks in 23,056 rows, once at each start |
| `listUsageTotalsByScope(scopeKind, ids)` | `listUsageTotalsByAnalysis` (`cli/src/db/primary_query.ts:532-553`) takes the scope kind as a parameter, and the analysis callers pass `analysis`. No copy of the query | `idx_llm_usage_scope (scope_kind=? AND scope_id=?)`, one probe for each id, with no temporary B-tree for the `GROUP BY`. 100 ids with 50 rows each, at 1,005,000 rows: 0.54 ms. The index does not cover the token columns, thus each row also reads the table |
| `listProjectSiblings(projectId, analysisId, limit)` (new, the view) | `SELECT a.id, a.name, a.slug, a.last_activity_at, n.cached_path FROM analyses a JOIN anchors n ON n.id = a.anchor_id WHERE a.project_id = ?1 AND a.id <> ?2 AND NOT EXISTS (SELECT 1 FROM legacy_input_moves m WHERE m.analysis_id = a.id) ORDER BY a.last_activity_at DESC, a.id DESC LIMIT ?3`, with the limit 50 of the harness. A sibling with a mark stays out until its legacy move deletes the mark (decision 2). The port does no move and no `stat` | a backward range on `idx_analyses_project_activity`, a probe of the PK of `legacy_input_moves` and of `anchors` for each row, and no temporary B-tree. 10,000 analyses in the project: 0.047 ms with no mark, 2.6 ms when each is marked (the state right after migration 14, 0 rows) |
| `listAskedSiblings(projectId, analysisId, ids)` (new, the view) | The analyses among at most 50 asked ids that are other analyses of the project, with no mark and with an anchor row, newest activity first: `FROM json_each(?3) j CROSS JOIN analyses a ON a.id = j.value JOIN anchors n …`. `CROSS JOIN` fixes the order of the join, because the database has no statistics | a search of the PK of `analyses` for each id, and a sort of at most 50 rows. 0.024 ms |
| `listMarkedAnalysisIds(projectId, limit)` (new, the view) | `SELECT m.analysis_id FROM legacy_input_moves m CROSS JOIN analyses a ON a.id = m.analysis_id WHERE a.project_id = ?1 ORDER BY m.analysis_id LIMIT ?2`, with the limit 1001 | a scan of the marks of each project. 0.004 ms with no mark, 1.78 ms at 10,000 marks of other projects. Only migration 14 writes a mark, thus the cost only goes down |
| `listUnmarkedSiblingIds(projectId, analysisId, limit)` (new, the view) | The ids of `listProjectSiblings`, with the limit 1000, for a readable set past 1000 marks | the plan of `listProjectSiblings`. 0.40 ms for 1001 ids, 2.6 ms when each is marked |
| `listLegacyInputMoves(afterAnalysisId, limit)` (new, the moves at the start of the server) | `SELECT m.analysis_id, a.slug, a.anchor_id, n.cached_path FROM legacy_input_moves m JOIN analyses a ON a.id = m.analysis_id JOIN anchors n ON n.id = a.anchor_id WHERE m.analysis_id > ?1 ORDER BY m.analysis_id LIMIT ?2`, in keyset pages of 1000. An empty page ends the read. The move compares `anchor_id` with the marker at `cached_path` | a range on the PK of `legacy_input_moves`, probes of `sqlite_autoindex_analyses_1` and of `anchors`, no temporary B-tree. 99,953 marks: 100 pages in 306 ms, the slowest page 4.8 ms |
| `listLegacyInputMovesOfProject(projectId)` (new, the moves at a chat open) | `SELECT a.id, a.slug, a.anchor_id, n.cached_path FROM analyses a JOIN legacy_input_moves m ON m.analysis_id = a.id JOIN anchors n ON n.id = a.anchor_id WHERE a.project_id = ?1`. At most one row for each analysis of the project | a range on `idx_analyses_project_activity`, probes of `anchors` and of the PK of `legacy_input_moves`. 10,008 analyses: 6.6 ms when each is marked, 3.9 ms with 1 % marked, 2.8 ms with no mark left |
| `deleteLegacyInputMove(analysisId)` (new, the legacy move) | `DELETE FROM legacy_input_moves WHERE analysis_id = ?` | PK |

The input functions `insertAnalysisInput` (`:118-128`), `deleteAnalysisInput` (`:135-140`),
`relocateRawInputPrefix` (`:198-220`), and the readers of `analysis_inputs`
(`cli/src/db/primary_query.ts:292-335`) go away with the table. `constraintOf`
(`cli/src/db/util.ts:69-85`) maps `SQLITE_CONSTRAINT_TRIGGER` with the message
`analyses.project_id must not be NULL` to the new kind `project_required`. Each other trigger refusal
stays `mutation_failed`.

A source row always has its project, because `sources.project_id` is `NOT NULL` with the cascade.
Thus no sweep deletes a source with no project. `inflexa source rm` matches a path that a person
typed in the items of the source, which it reads through the item list: the entry, then the stored
path and the real path (decision 10). On win32, a typed path that does not resolve compares its fold
with the fold of each stored path, with the fold function of `entry_key`, and two matches refuse the
remove (`straße` and `strasse` fold to one value). `COLLATE NOCASE` is not the compare of win32,
because it folds ASCII letters only: it finds no item for `É` against `é`.

**The states of the items.** `writeSourceState` writes one row of `source_item_states` for each item
of the pass, in chunks of 1000 items, thus the memory holds one chunk. A pass reads each item already,
thus the write adds one statement for each 1000 items:

```sql
INSERT INTO source_item_states (state, rule, reason, staged_files, staged_bytes, skipped_files,
    refused_files, item_id)
SELECT j.value ->> 'state', j.value ->> 'rule', j.value ->> 'reason', j.value ->> 'stagedFiles',
       j.value ->> 'stagedBytes',
       j.value ->> 'skippedFiles', j.value ->> 'refusedFiles', i.id
FROM json_each($states) j CROSS JOIN source_items i
     ON i.id = j.value ->> 'itemId' AND i.source_id = $sourceId AND i.removed_at IS NULL
WHERE true
ON CONFLICT (item_id) DO UPDATE SET state = excluded.state, rule = excluded.rule, reason = excluded.reason,
    staged_files = excluded.staged_files, staged_bytes = excluded.staged_bytes,
    skipped_files = excluded.skipped_files, refused_files = excluded.refused_files
WHERE (state, rule, reason, staged_files, staged_bytes, skipped_files, refused_files) IS NOT
      (excluded.state, excluded.rule, excluded.reason, excluded.staged_files, excluded.staged_bytes,
       excluded.skipped_files, excluded.refused_files);
```

- The join to the live items drops the outcome of an item that a remove made a tombstone during the
  pass. Thus the foreign key never fails, and the state of a tombstone stays as it was. `CROSS JOIN` fixes the order: the form with `JOIN` scanned the items of
  the source for each element, and did not end in 600 s.
- The `WHERE` of the update writes no row whose state did not change. Thus a pass that changes nothing
  writes no page of the table.
- The delete of a tombstone (`deleteTombstones`) takes its row with it by the cascade, thus the write
  needs no delete.

**The add of an item.** The caller gives `addItems` the canonical real paths and the kinds of the refs,
after the source rules, with no path two times. The caller mints one `randomUUIDv7()` for the source.
In one `IMMEDIATE` transaction:

1. Make or read the source:

   ```sql
   INSERT INTO sources (id, created_at, updated_at, kind, project_id) VALUES (?1, ?2, ?2, 'local', ?3)
   ON CONFLICT (project_id, kind) DO UPDATE SET updated_at = excluded.updated_at RETURNING id;
   ```

   The `RETURNING` gives the minted id for a new source, and the stored id else. When the project row
   is gone, the foreign key fails. The function then gives a `constraint_violation` of kind
   `foreign_key`, and writes nothing.
2. One probe reads the live items at the request paths and seeks a live direct file under each
   distinct parent on `uq_source_items_path`. The probe prefers a shared mount when an isolated
   file sorts first. It materializes the parent results once, then checks each reused file entry
   and each candidate mount on `uq_source_items_entry`. The same statement checks for a file
   tombstone at the request path on `idx_source_items_removed_path`. The code allocates new entries in request order and
   records its choices in memory.
3. One upsert writes or refreshes the items.

   ```sql
   INSERT INTO source_items (id, created_at, updated_at, path, entry, entry_key, is_dir, source_id)
   SELECT r.value ->> 'id', ?1, ?1, r.value ->> 'path', r.value ->> 'entry', r.value ->> 'key',
          r.value ->> 'isDir', ?2
   FROM json_each(?3) r WHERE true
   ON CONFLICT (source_id, path) WHERE removed_at IS NULL DO UPDATE SET updated_at = excluded.updated_at, is_dir = excluded.is_dir
   RETURNING id, path, entry;
   ```

   The conflict target names the partial `uq_source_items_path`, thus a tombstone at the path is no
   conflict, and the add makes a new row with a new id and a new entry. A ref that is a live item
   already carries its stored entry. Thus the upsert changes only its kind and
   its `updated_at`, and its id, its entry, and its `created_at` stay. `WHERE true` is the parse rule
   of SQLite for an upsert after a `SELECT`. Probe: an upsert row with a known path, a new id, and any
   entry updates that row, because the entry trigger leaves out the row of the same path. A row with a
   new path and the key of a known entry fails with `SQLITE_CONSTRAINT_TRIGGER`.

The write lock of the transaction makes the probe a guard: no other add can take an entry before the
commit. The count of statements does not grow with the refs.

The benchmark used Bun 1.4.4, SQLite 3.54.0, and a warm WAL database with 223,771 live rows in
other sources. All of these rows matched the path range of the first parent. There were no
existing items in the source of the add. Each time is the median of nine runs, in milliseconds.
The benchmark rolled back each add after it took the time so that each run started with the same rows.

| Add | Item rows | Mounts | Old probe | New probe | Old add | New add |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| One file under the matching parent | 1 | 1 | 14.024 | 0.017 | 14.351 | 0.083 |
| Files under the matching parent | 1,000 | 1 | 16.122 | 1.087 | 21.660 | 6.455 |
| Parents with the same 252-byte base name | 200 | 200 | 0.907 | 0.864 | 6.400 | 6.749 |

Each add used three statements. SQLite `EXPLAIN QUERY PLAN` gave these parent searches before and
after the index change. Both parent subqueries use the same search. Scans in the probe read request
data and intermediate results.

```text
Before: SEARCH m USING INDEX uq_source_items_path (path>? AND path<?)
After:  SEARCH m USING INDEX uq_source_items_path (source_id=? AND path>? AND path<?)
```

**The relocate of the items.** `relocateAnchors` refuses three prefix cases before its transaction.
It then writes nothing, and gives a value on the ok channel:

- `{ type: "root_prefix" }`, when the old or the new prefix is a root: `/`, `X:\`, or `\\server\share`.
  Both forms of `inflexa relocate` refuse such a prefix before the dry run and before any write. The
  message is `relocate cannot move "/" or move a folder to "/"; name the folder that moved`. Without the
  refusal, `under(c, '/')` reads the second character of `c`, thus it matches only the path `/`. And
  `/data` to `/` makes `//x`, which the `CHECK` of `source_items.path` refuses.
- `{ type: "non_canonical_prefix", prefix }`, when a prefix is not `canonicalPath(prefix)` in its own
  form (decision 10). Without the refusal, `/data/` to `/archive` moves no row, because
  `under(c, '/data/')` reads the seventh character of `c`. And `/data` to `/archive/` makes
  `/archive//x`, which rolls back the transaction with a `constraint_violation` that has no message for
  the person.
- `{ type: "mixed_prefix_forms" }`, when the two prefixes have two forms. A POSIX path cannot hold a
  tail with `\` separators, and the `CHECK` of `source_items.path` refuses the mix.

The command resolves both prefixes with `path.resolve` (`cli/src/client/commands/anchors.ts:33-34`),
thus it gives canonical prefixes. The function still refuses, because a route can give it any string.

One `IMMEDIATE` transaction writes the anchors and records each live item and its target path in a
temporary SQLite table. The item lookup uses a range seek per source. Its lower bound is the old
prefix. Its upper bound appends the character after the path separator in binary order. A boundary
test limits matches to the prefix itself and paths below it. The bounds use `/` and `0` for POSIX,
and `\` and `]` for win32.

A target path held by an unmoved live item of the same source causes a duplicate-path merge.
The old row becomes a tombstone at the target, and the result includes its id, source id, and entry.
The temporary table identifies rows that vacate their paths, including when one prefix holds the other.

The transaction reads the remaining items in pages of 1,000. It keeps an entry when the item can
keep its mount at the target. For a file, an unmoved sibling can hold the old mount at a different
parent. A live file at the target parent can also give that parent a different mount. A change to
the base name of the parent or folder item causes the item to take a new entry.

The transaction moves the rows that keep their entries to a temporary prefix in the form of the old
path. It sets `removed_at` on the other rows and keeps their old paths and entries for cleanup.
This frees the old live paths before the transaction writes the target paths of the retained rows.

The transaction probes the replacements in pages of 1,000. It uses the mounts of the live rows
at the target parent and applies the same entry rules as the add. Each replacement gets a new
UUIDv7. The result counts each replacement once as a moved item. Only duplicate-path merges
appear in `merged`. All anchor, path, and tombstone changes commit together.

**The item list.** One page of the items of a project runs a fixed count of statements, whatever the
page size: `listItems`, the page and the total, two SQLite statements. The view of the source runs:

1. `getProjectSource`: one SQLite statement.
2. One call of the harness for the profile state of the source: `cortex_source_profiles WHERE
   source_id = ANY($1)`, a probe of its primary key.
3. `listUsageTotalsByScope('source', [sourceId])`: one SQLite statement.

The staged size and the counts come from `staged_bytes` of `source_states` and the counts of the report
in `source_reports`. No read counts `cortex_source_files`, because a count reads each record of the
source. The view of the source carries the counts of the report, and no path of it. The detail gives
the whole report through `getSourceReport`.

The state and the counts of an item come from its row of `source_item_states`. For an
item with no row there, the
server applies the string rules of decision 3 to the stored path, in the process. These rules are
the dot rule and the path rule of the harness. They also compare the path with the real paths of the
protected folders and of the folders above them. The rules of an identity read the disk, and the
first pass applies them.

**The reads of the start sweep in Postgres (harness H6).** `cortex_source_profiles` has the key
`source_id`, thus its ids take no `DISTINCT`: a scan of the key reads one entry for each source.
`cortex_source_files` has the key `(source_id, path)`, with one row for each file. There a
`SELECT DISTINCT source_id` reads each record of each source. The accessor of H6 reads the distinct
ids with a loose index scan, which descends the primary key once for each distinct id:

```sql
WITH RECURSIVE ids(source_id) AS (
    (SELECT source_id FROM cortex_source_files ORDER BY source_id LIMIT 1)
    UNION ALL
    SELECT (SELECT f.source_id FROM cortex_source_files f
            WHERE f.source_id > ids.source_id ORDER BY f.source_id LIMIT 1)
    FROM ids WHERE ids.source_id IS NOT NULL
)
SELECT source_id FROM ids WHERE source_id IS NOT NULL;
```

The sweep checks the candidate ids in SQLite in chunks of 500 (`listSourceIds`). It removes the records
of the orphan ids of each chunk with one statement, `DELETE FROM cortex_source_files WHERE source_id =
ANY($1)`. That is a batch accessor of H6 on the primary key `(source_id, path)`. It removes their
profiles with one call of `removeSourceProfiles` (H2, at most `SOURCE_PROFILE_REMOVAL_MAX_IDS`, 500).
Thus after a restore of SQLite, a sweep makes one removal of profiles and one delete of records for
each 500 orphan ids.

Measured by the harness lane (task 3.5, `EXPLAIN (ANALYZE, BUFFERS)` on 1,000,000 records over 1,000
sources): a page of 1000 records (`readSourceFilePage`) is one range of the primary key, 0.06 ms to 0.14
ms. The loose index scan of the source ids (`listStoredSourceIds`) takes 6.7 ms for 1,000 ids and 0.57
ms for 100, against 42 ms for `SELECT DISTINCT source_id`. A delete of the records of 500 stored ids
(`deleteSourceFilesOfSources`) takes 97 ms, a sequential scan, because the 500 ids hold half of the
table. A delete of 5 ids takes 1.2 ms. A chunk of ids with no record gets a sequential scan by the
estimate (30 ms at 1,000,000 records). The sweep also removes the records of the roots with no row,
which often hold no record. Thus such a chunk can cost that scan, once at the start, and only after a
stop that left orphans.

## Risks / Trade-offs

- [A source on another volume, or on a file system with no links, costs its size again] → The add
  warns with `copyWarning`, and the view of a source names the files that a pass copied. The person can
  keep the data on the volume of the data root.
- [An edit in place of a linked file changes what an analysis reads before the next pass] → Accepted by
  the user, the same as the inputs before (decision 5). The next pass writes the new hash and marks the
  profile pending.
- [A linked file that only its owner reads is not readable in a sandbox whose workload is another user]
  → The mode of a link is the mode of the file of the person, and the CLI never changes it (decision 4).
- [`bun:ffi` is experimental in Bun] → It holds only the opener of win32 (`ShellExecuteW`). A failed
  load gives `open_failed`, and the TUI shows the path.
- [A folder that a person names exposes its files with no dot, also a secret] → Model A, decided by the
  user. Dot entries and symbolic links are skipped, and the source list shows each staged file.
- [A folder item skips its symbolic links to files, which the retired staging followed] → A cost: a
  layout of links, common for sequence data, stages none of the linked files. The report of the pass
  names each skipped link and tells the person to add its target as an item. A link is skipped,
  because the walk opens each entry with `O_NOFOLLOW` (decision 5), and a followed link can leave the
  folder that the person named.
- [Two projects that add one folder pay two profiles] → Each project has its own Local files source,
  thus its own links and its own profile. The links cost no bytes. A source shared by two projects would
  show the files of one project to the other (a decision of the user).
- [The migration widens what each analysis reads] → Each input of an analysis becomes an item of the
  Local files source of its project, thus each other analysis of that project reads it. That is model
  A. A refused input becomes a `refused` item that stages nothing, and the item list shows it with its
  rule.
- [Each migrated project starts a profile] → The first pass of its source triggers its profile, with
  its sandbox and model cost. It starts only at the first chat open of the project or a refresh.
- [Until the first source profile of a migrated project completes, the harness falls back to the
  analysis profile] → That profile names paths under `data/inputs/`, which the legacy move took away
  (harness design, decision 9, "Read"). The agent gets `not_found` for such a path, and the files are
  under `/project/{sourceId}`. The window ends at the first completed source profile.
- [A file that changes on each copy has no hash] → The record has no hash, thus the harness drops its
  PROV edge, and the source reports the file.
- [A file system with coarse timestamps hides a write of the same size in the same tick during the
  copy] → FAT, exFAT, and HFS+ store times of one second or coarser. The staged copy can then mix two
  versions. Accepted, because the change time is the finest signal that the CLI can read.
- [FAT and exFAT give the modification time as the change time] → There, a replace of a file with one
  of the same size and the same modification time (`cp -p`, `rsync -t`) keeps the tag, and the pass
  does not stage it again. Accepted: a refresh after such a copy does not help either, and the person
  can remove the item and add it again.
- [An edit of a source outside Inflexa stays out of the staged files until the next pass] → A pass runs
  at each open of a chat and at each refresh. The accepted limitation of the harness design.
- [A project can still hold analyses of two file systems] → A project that grouped folders of two
  volumes before this change, a folder that a person moves to another volume, and a join while a folder
  of the project was absent or did not answer. The join refusal cannot see these cases, and the view
  hides no sibling (harness H1). The sibling rule then compares change times from two file systems. On
  one machine, local file systems take their times from one clock, thus the risk is the coarse
  timestamps above and a network file system with its own clock. Accepted: no folder project makes such
  a project, and the person made each such grouping.
- [A sibling whose old tree cannot move stays out of the view] → A folder that refuses the rename
  (`EROFS`, `EACCES`) keeps its legacy mark, and the view leaves out that sibling, also when the person
  can read it (harness H1). A mount of its workspace root would give each sibling the old tree: dot
  entries, followed links, and hardlinks to live files. The server logs the failure at each attempt.
  The person makes the folder writable, and the next chat open of the project moves the tree.
- [Linux has no reveal of an item with no new dependency] → The reveal opens the pinned folder of the
  item: the step folder or the workspace root, which no sandbox can replace. The person sees a folder
  above the item, not the item selected. The D-Bus call `org.freedesktop.FileManager1.ShowItems`
  selects the item, but the file manager reads the path later, thus a swapped folder moves it, and it
  needs a D-Bus client.
- [Windows and WSL show no Explorer view at all] → Each reveal, `inflexa open`, and `open-directory`
  give the path, and the person opens it by hand. Explorer reads the entries of the folder that it shows, and an agent
  file can name an icon on `\\host\share`, which Explorer fetches with the credentials of the person.
  The write folder of a step gets the mode `0777` on the host when the engine needs it
  (`harness/src/sandbox/create-sandbox.ts:193`, `stepTreeAccess` `world-writable`), thus another local
  user can also write into it. That mode is a fact of the harness outside this change.
- [A PDF reader can run the script of a PDF] → Acrobat Reader runs PDF JavaScript in its own sandbox,
  and Preview, PDFium, and Edge run none. Accepted: `pdf` is in the list by the decision of the user.
- [`ShellExecuteW` through `bun:ffi` is not probed on Windows] → No Windows machine was at hand. A
  failed load gives `open_failed`, and the TUI shows the path, thus a change of Bun costs a click of
  the person, never a shell. The Bun FFI docs give the suffix `dll` on Windows and `u64` for a
  `HANDLE`, and no UTF-16 type, thus the wide string of the path goes as a buffer of UTF-16LE with a
  terminating NUL.
- [A source in a cloud folder with files on demand downloads each file] → OneDrive and other sync
  clients keep a placeholder that the first read downloads. `stat` does not show the attribute, thus
  the first pass of such a folder downloads it whole. Accepted: the person named the folder, and the
  staged copy needs the bytes.
- [On win32 a junction swapped in between the check and the open moves the open] → The pass checks the
  real path before the open, the same as the read tools of the harness, because Node has no
  `O_NOFOLLOW` on win32. A process of the person that writes into the item folder can swap a
  subfolder for a junction between the check and the open, and the pass then stages a file outside
  the item. A sandbox mounts the folders read-only and cannot make the swap. Accepted for now (a
  decision of the user, 2026-12-16). A later change proves each opened file from a handle of
  `CreateFileW` and `GetFinalPathNameByHandleW` through `bun:ffi`, for the pass and for the read
  tools of the harness.
- [An agent path can reach a network server through a symbolic link that the person made] → A Windows
  symbolic link needs a privilege that a sandbox does not have. Accepted: the person made the link.
- [A chart card and an HTML report no longer open in one click in the TUI] → The person opens the
  revealed file from the file manager, or reads it in Flamme. A decision of the user: a browser runs the
  script of an `html` or `svg` file, and a spreadsheet the formulas of a `csv` or `xlsx` file.
- [The busy gate of a remove reads the work of its own channel] → A turn of the other channel that runs
  during a remove keeps its mount until it ends; its next turn revokes the entry first. The two
  channels run on one machine for one person, a developer with a dev build beside a release.
- [A preview of an agent document costs its size] → The copy is one file,
  for an act of the person, and the server removes each preview after 24 hours.
- [A restored SQLite file names sources whose roots are gone] → The next pass stages them again. A
  restored file that lacks a source loses its root, its records, and its profile at the start sweep.
- [The old `data/inputs/` trees no longer open from an old PROV record] → The bytes stay in
  `.inflexa/legacy-inputs/<slug>`, and the record keeps its hash.

## Migration Plan

1. One release of the CLI with the harness release of `project-runtime-boundary`, in one pull request,
   because the CI of the CLI links the working copy of the harness (root `CLAUDE.md`).
2. At the first start, the runner writes `agent.db.pre-14`, and migration 14 runs before the boot. The
   legacy move of the old `data/inputs/` trees runs in the background. The first open of a chat of a
   project stages its sources.
3. Rollback. The old CLI skips each migration above its own (`cli/src/db/primary_migrations.ts:558-559`)
   and then reads `analysis_inputs`, which migration 14 dropped. Thus a rollback restores the copy, in
   this order:
   1. Stop the servers of both channels and each other process of the CLI, because they share
      `agent.db`.
   2. Delete `agent.db-wal` and `agent.db-shm`. Production never closes the connection
      (`cli/src/db/primary.ts:32-37`), thus a WAL can stay after an exit, and SQLite replays its commits
      of version 14 onto the restored copy.
   3. Copy `agent.db.pre-14` to `agent.db`. Do not move it: the copy stays for a second attempt.
   4. Move each `legacy-inputs/<slug>` back, and run the harness rollback of its own design. The
      sources dirs are then unused, and a person can delete them.

   Each write to `agent.db` after the upgrade is lost: each analysis, project, source, and usage row,
   and each other change since the first start of the new release. Probe (bun:sqlite): a database at
   version 13, its copy, a commit of version 14, and a kill of the process left a WAL of 37 KB. The copy
   restored beside that WAL opened at version 14 with no `analysis_inputs`. The same copy after the
   delete of the WAL and the SHM opened at version 13 with `analysis_inputs`.

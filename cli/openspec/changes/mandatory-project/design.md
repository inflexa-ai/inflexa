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
  (`cli/src/lib/env.ts:601-604`, `postgres-dev`).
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
an analysis, and a detach of a source take it. Each reads `analyses.project_id` (a detach: the project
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
analysis into the project. A delete of an empty project detaches its sources (decision 4) in the same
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
- Each input becomes a source of the project of its analysis, one source for each absolute path. The
  migration applies no source rule, because a migration reads no disk and the rules compare identities
  on the disk (decision 3). The first pass of a source applies each rule, and a refused source stages
  nothing and shows `refused` with its rule. Before that pass, the source list applies the string rules
  of decision 3. An input whose anchor row is gone, or whose path is not absolute, becomes no source,
  because its absolute path is unknown. The migration writes each such input to the log at the level
  `warn`, with its count. A project can get more than 64 sources: the migration keeps each one, and logs
  each such project at the level `warn` (decision 3).
- The migration marks each analysis in `legacy_input_moves` for the legacy move below.
- The migration never fails on a row that a hand edit left: a dead anchor, a dead project, or a dead
  path. The file is the property of the person (`cli/CLAUDE.md`, "Local state can go out of agreement").
- Before migration 14, under the instance lock `db-migrate`, the runner writes a copy of the database
  to `{data root}/agent.db.pre-14` with `VACUUM INTO`, through a partial file and a rename. That copy
  is the rollback (Migration Plan). A copy that fails, also on a full disk, refuses the migration with
  `migration_failed` and the free space that it needs.

The Postgres side needs no step of the CLI. The first harness migration of the release ends each
workflow of the old release (harness decision 3). A server of a channel stops before the server of the
new release of that channel starts, thus no rolling update crosses the change. The dev and production
channels share `agent.db`: a dev build that runs migration 14 also changes the database of an installed
production binary of an older release. That is true of each migration today.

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

### 3. What the CLI mounts (question 3)

The CLI mounts only the sources that a person names. It mounts no folder by default: not the folder
of the analysis, not the folder of the project, and not the home folder. A default mount of the folder
of an analysis would expose each file in it that has no dot, also a secret. A new folder project has no
source.

A source is one folder or one file:

- A person names it with `inflexa new <paths>`, `inflexa source add`, the TUI picker, Flamme, or the
  `manage_sources` tool of the agent after the approval of the person.
- The CLI stores the canonical real path of the source. Decision 4 gives the key. The server
  normalizes each given path (a relative path of the agent, which `list_launch_dir` gives and an agent
  can write as `./x`, joined to the real path of the folder of the analysis first), applies the dot
  rule below to the normalized path, then resolves the real path with `realpath(3)`, which opens no
  file, thus a named pipe that the agent made blocks nothing. Thus one location gets one answer,
  whatever the form of its path. A path that does not resolve is refused.
  The server applies the rules below before it asks the person, and the approval request of
  `manage_sources` shows the real path. The server refuses an
  attach of the agent whose real path is not that joined path, or not its given absolute path, thus a
  symbolic link cannot carry the agent to a location that the person did not see. A person who names a
  path through a link gets the real path in the result.
- A project holds at most 64 sources, the count that a sandbox mounts (harness `project-read-view`).
  An attach that passes it is refused with 409 `too_many_sources`, with the count and a message that
  asks the person to name the folder that holds the files. A source that the project holds already
  does not count again. The view and the source list give the sources in the order of their attach to
  the project, newest first, thus a new attach mounts. A project that the migration left above 64 keeps
  each source, the harness mounts the 64 newest that a pass staged, and the source list tells it.
- A file source stages its file at `files/{base name}`. Thus the path of a file in its source is never
  empty, and a record never has the empty path that the path rule of the harness refuses. A folder
  source stages its tree at `files/{path in folder}`.

**The source rules.** The CLI refuses a source when its given path has a segment that starts with a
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
  at `/{siblingId}`. It also covers `~/.ssh`, `~/.aws`, `~/.local`, and a file source `.env`.

"Is", "holds", and "is under" compare identities, not strings: the `(st_dev, st_ino)` of the source and
of each folder above it, against the identity of each protected folder and of each folder above it.
Thus a second path to a protected folder is refused too: a bind mount or an automount on Linux. On
macOS, `realpath(3)` gives one path for a firmlink (`/System/Volumes/Data/Users/<name>` gives
`/Users/<name>`, with the same identity, a probe on macOS 26) and the case of the disk, thus no rule
folds case. The rules apply at each attach, and again at the start of each pass, before the pass makes
or writes a file. The pass writes the rule that refuses a source into the state of its channel. A
refused source stages nothing, mounts nothing, starts no profile, keeps the staged files of an earlier
pass, and shows `refused` with its rule. The string rules read no disk: the dot rule, the path rule,
and a compare of the stored path with the real paths of the protected folders and of the folders above
them. The source list applies them to a source with no pass in the channel, thus a source that the
migration made from the input `/Users/ana` shows `refused` before its first pass.

**The walk of a folder source.** The walk skips each entry whose name starts with a dot, each symbolic
link, each entry that is not a regular file or a folder, each folder whose identity is a protected folder
or a folder above one (a mount of the data root inside a source), the noise folders, and the files that
the harness quarantines (`project-sources` lists both; they are the lists of the retired
`input-staging`). It reads names as bytes, and it refuses a name that is not valid UTF-8. A file whose
path breaks the path rule of the harness is not staged. An entry that the walk cannot read (`EACCES`,
`EIO`) is skipped and keeps its staged copy and its record, thus a change of a mode loses no copy. The
report of the pass counts each skip and each refusal by its reason, with at most 100 paths of each
reason, thus a person sees why a file of the folder is not in the source. The reason of a skipped
symbolic link tells the person to name the target of the link as a source. Decision 5 gives the rule
against a swap during the walk.

A person who names a folder exposes its other files to the agent: that is model A of the harness
design, which the user decided. A secret file with no dot in a named folder is readable. The CLI
accepts this because the person named the folder, and the source list shows each file of a source.

### 4. The sources of a project, and their roots

- **The key.** `sources.path` is the canonical real path, unique. One location thus has one source,
  whatever anchors exist above it now or later, and two projects that name one location share one
  source, one staged copy, and one profile (harness decisions 2, 5, and 9). A key relative to the
  nearest anchor is refused: an anchor made later above a source gives a second key for the same
  location.
- **A move of a folder.** A passive heal of an anchor writes only the anchor row, and rewrites no
  source path. The heal cannot tell a moved folder from a new folder at the old path: after
  `mv /data/trial /data/trial-v1; mkdir /data/trial`, a source `/data/trial/counts` of a project of the
  new folder must keep its path. Only `inflexa relocate`, an act of the person, rewrites the path of
  each source at or under its old prefix, through `relocateAnchors` in the transaction of its anchor
  rows (section "Queries and mutations"). When a new path is already a source, the transaction moves
  the links to that source and deletes the moved row, also when one prefix holds the other. It queues
  nothing: the root, the records, and the profile of the deleted row are orphans that the next start
  sweep removes. The bulk form `inflexa relocate --from <old> --to <new>` rewrites the sources under
  the old prefix also when no anchor is under it: after a passive heal moved the anchor, and for a
  source with no anchor above it. Today the bulk form ends with no write when no anchor is under the
  prefix (`cli/src/modules/anchor/backstop.ts:120-123`), and the pair form needs the old path of a
  tracked anchor (`:100-101`). After a passive heal, a source under the old path shows `unreachable`,
  or stages the folder that is now at that path, until the person runs the bulk form, or removes the
  source and attaches the new path.
- **The source name** in the view of the harness is the base name of the path, cleaned by the name rule
  of decision 1.
- **The channel.** One local server runs for each build channel, and the channels share `agent.db`.
  Each channel has its own Postgres, thus its own records and profiles. Thus each fact of a source that
  depends on its staged copy is kept for each channel: the root, the package farm (decision 6), and the
  rows of `source_states` (the staged bytes and the pending profile) and of `source_reports` (the report
  of the last pass). The source row and its links are shared, because the person names a source once.
- **The root** of a source is `{sources dir}/{sourceId}`, with `files/`, `profile/`, and `.staging/`. The
  sources dir is `{data root}/sources` for the production channel and `{data root}/sources-dev` for the
  dev channel, the same split as `postgres-dev` (`cli/src/lib/env.ts:601-604`). Only the server of a
  channel writes its roots. The root never depends on the folder of the source, thus a move of that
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
- **A detach** takes the lock of the project (decision 1), and refuses with 409 `busy` and the reasons
  while an analysis of the project has live work, because a sandbox of that work mounts the root of the
  source. A detach that leaves a source with no project deletes the source. The row goes first, in the
  transaction of the detach, with the guard "no link remains" in the delete statement. Thus a
  concurrent attach either keeps the row or makes a new source. After the commit, the cleanup runs in
  the queue of the source (decision 5), after each queued pass. It cancels the pending profile trigger
  of the source, calls `removeSourceProfiles({ sourceIds: [sourceId] })` (H2), deletes the records of the source from
  `cortex_source_files` (H6), removes the package farm of the source (decision 6), and removes the root
  last. A queued pass of a source whose row is gone stops and writes nothing. The server of the other
  channel removes its own copy at its next start sweep.
- **The start sweep** runs in the background at the ready edge of the runtime, because it needs the
  Postgres of the channel. Each route serves during the sweep, the setup routes too. The queues of the
  sources start after the sweep, thus no pass or trigger races it. The sweep:
  - deletes each source row with no project, the same as a detach
  - removes each folder in the sources dir that is a real folder (not a symbolic link), whose name is a
    UUIDv7, and that names no source row, after its profile, its records, and its farm
  - reads the distinct source ids of the source ledger and of `cortex_source_files` in its Postgres
    (H6, a loose index scan), and for the ids that SQLite does not hold removes the profiles with
    `removeSourceProfiles` and the records, one call of each for each chunk of 500 ids (H2, H6)
  - runs the orphan reconcile of the source ledger (harness decision 9)
  - arms the profile trigger of each source whose `source_states` row of the channel has a pending
    profile (decision 5)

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
source.

**The copy.** When the link fails with `EXDEV` (another file system, also a mount inside the source),
`EPERM` or `EACCES` (Linux `protected_hardlinks` refuses a link to a file of another user that the
person cannot write), `EMLINK`, `ENOTSUP`, or `EOPNOTSUPP` (exFAT, FAT, and other file systems with no
links), the pass copies the bytes from the open descriptor, up to the size of its `fstat`. The CLI has no
clone: each file system of the table that clones can link too, and a link costs no second inode.

**The copy warning.** At its start, the server links a probe file inside its sources dir once, and
keeps the result. The add routes and the probe route give `copyWarning`, and the approval request of
`manage_sources` shows it, when the sources dir cannot link, or when the device of the source is not
the device of the sources dir. They decide it after the source rules pass, and they read only the `stat`
of the source. A file that a pass copies for a reason that the attach cannot see (a mount inside the
source, a file of another user) counts in the report of the pass (`copied` and `copiedBytes`), and the
view of the source gives the warning from that report.

**The stage of one file**, in the one writer of its source:

1. Open the file by descriptor and `fstat` it. A path that is no longer a regular file goes to step 7.
2. The version tag is `{size}:{mtimeNs}:{ctimeNs}` of that `fstat`. When the record has an equal tag
   and a hash, and `files/{path}` exists and is the same inode as the descriptor (a link) or the record
   says it is a copy, the stage of the file ends. An edit in place changes `mtimeNs` and `ctimeNs`, and a
   replace by a rename gives the path a new inode and the change time of the rename. The tag holds no
   device and no inode number: the device of an external disk changes with the order of its connection,
   and an exFAT or vfat inode on Linux changes at each mount, thus each connection would stage the source
   again and start a profile that no person asked for.
3. Clear the hash of the record (H6), in the batch of step "the access plan" below, before the staged
   entry changes.
4. Link the file into `.staging/{random}` of the root and prove the link, or copy from the descriptor.
   The pass hashes the bytes from the open descriptor: a copy hashes while it streams.
5. `fstat` the descriptor and `lstat` the path again. When `dev`, `ino`, `size`, `mtimeNs`, or
   `ctimeNs` changed, the source changed during the hash: remove the temporary entry, keep the record
   with no hash, and try the file again at the end of the pass, at most two more times. A file that
   changes on each try keeps no hash, and the source reports it. FAT and exFAT give the modification time
   as the change time (Risks).
6. Rename the temporary entry to `files/{path}`, then write the hash, the size, the version tag, and
   `staged_at` of the record (H6). The pass sets no mode on a staged file: a mode of a link is the mode of
   the file of the person. A copy gets the mode `0444`.
7. For a file that is gone: clear the hash, remove `files/{path}`, then delete the record. The removal
   unlinks a name in the root, and never changes the file of the person.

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
  holds for a copy. For a link it holds from a pass until the first edit in place after it. This change
  asks the harness to state that limit of an embedder that links (inflexa-1048, the owner of
  `project-staging`).

At its start, after the source rules pass, a pass makes `files/` when it is absent, and it empties
`.staging/`. Thus an empty source or a source that was unreachable at its first pass has `files/`, and
its profile completes as empty (harness decision 9). A partial copy of an earlier crash does not stay.

A source is not reachable when its own path is absent or cannot be read, when its `stat` fails with
`ESTALE` or `EIO`, when the folder of a folder source with records is empty, or when the parent folder
of a file source is absent or empty. An unmounted disk, and an autofs or NFS mount point that stays as an empty
folder, look like this. Such a source keeps its staged files and their records, and shows
`unreachable`, the rule of the retired `input-staging` ("A source that is not reachable keeps its
staged files"). A file source whose file is absent from a parent folder that holds other entries is
gone, and its staged file goes. A person who empties a folder source keeps its staged copy until the
person detaches the source: the rule errs toward keeping data. An empty folder with no record is an
empty source, `ready`, whose profile completes as empty, thus a folder that a person attaches to fill
later is not `unreachable`. The kind of a source is the kind at its attach: a file source whose path is
now a folder, or a folder source whose path is now a file, shows `unreachable` and keeps its staged
files, and a new attach of the path changes the kind.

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
- A pass needs the Postgres pool of the runtime. An attach before the runtime is ready writes the rows,
  and its pass waits in the queue of its source for the ready edge and the start sweep. A pass does not
  wait for a transfer of the package store: only the profile trigger waits for the sandbox gate.
- The last pass of a source writes its report into the `source_reports` row of the channel, in the
  transaction of its `source_states` row (`writeSourceState`): the counts,
  the skips and refusals of the walk by reason (decision 3), and at most 100 paths that changed on each
  try. Thus a restart keeps the report.

On a file system with timestamps of one second or coarser (FAT, exFAT, HFS+), a write of the same size
in the same second as the copy is not seen (Risks).

**One writer.** The server runs each pass and each cleanup of one source in one queue for that source,
keyed by the source, the queue of the profile drives of today. Each channel has its own sources dir
(decision 4), thus no server of another channel writes a root.

**When a pass runs.** Each pass starts from an act of the person:

- the attach of a source
- `inflexa source refresh`, and the refresh action of the TUI and of Flamme
- the open of an analysis chat, for each source of its project (the drive of the open of today)

A start of the server stages nothing (`data-profile-launch`, "A client that starts the server stages
nothing"). A source that the migration made has no root until the first open of a chat of its project
or a refresh. No turn and no run launch waits for a pass. A file is readable when its rename is done.

**The profile trigger.** The harness triggers a profile after a change that a person makes through the
embedder. On one machine, each pass starts from an act of the person, and the files are the files of
that person, thus each change that a pass finds counts as a change of the person. A pass marks the
profile of the source pending in the row of its channel (`markProfilePending`), in a committed write
before its first change of a record or a staged file:

- at its start, after it made `files/` and emptied `.staging/`, when it is the first pass of the source
  in the channel (no row, or a row with a rule that refused the source), when the profile of the source
  is absent, or when the profile is `failed` and the pass comes from an attach or a refresh
- else before its first clear of a hash of a file that changed, appeared, or went

Thus a stop during a pass never leaves a changed record with no mark, and the last write of the pass
(`writeSourceState`) never clears the mark. A pass that the source rules refuse writes its rule with
`writeSourceRefused`, which clears the mark, and it cancels the armed trigger of the source. The table
`CHECK` keeps a refused source without a mark, thus the trigger and the start sweep never meet one.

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
| `ResolveProjectView` (H1) | SQLite reads only, with no file system call, because the harness resolves the view at each host read. `listViewSources`: each source of the project with a row of the channel and no rule that refused it, newest attach first, with the root and the name of each. A source with no row had no pass and has no `files/`, and a refused source mounts nothing. Then `listProjectSiblings` with the limit 50 of the harness: the other analyses of the project by `last_activity_at` descending, on the index `(project_id, last_activity_at, id)`, with no sibling that has a legacy mark (decision 2). `listAskedSiblings` adds each analysis that the call of the harness asks for (at most 50) when it is another analysis of the project with no mark. The readable set is `all` with no mark in the project, else `allExcept` the marked ids while they are at most 1000 (`listMarkedAnalysisIds`), else `only` the 1000 unmarked ids with the newest activity (`listUnmarkedSiblingIds`), with a warning in the log that names the project, because the harness refuses a set of more than 1000 ids. Each listed sibling is in the readable set. The port reads no sibling past these bounds, because the harness calls it at each host read of a root that is not its own. The port refuses a session whose `projectId` is not `analyses.project_id` of its analysis (decision 1). The local person can read each analysis and each source of the project. |
| The view of a source scope | `getViewSource`: the source and its root, with the same test of the row of the channel. Else the port rejects. Thus a trigger after a detach, or of a refused source, makes no profile. |
| One id for each set of files | One source for each canonical real path (decision 4). |
| No rolling update | A server of a channel stops before the new release of that channel starts. |
| The `auth` of the background work for H2 | `makeLocalAuth` (decision 5). The CLI wraps `createLocalRunAuthorizer`: for a source scope, the identity is `{ user: "inflexa-source-profile" }`. |
| The realizations keyed by a resource id | A source scope gets its own package farm for each channel, `source-{sourceId}` in the production channel and `source-dev-{sourceId}` in the dev channel, because the channels share the package store and each channel runs its own profile of a source. The farm is made at the first profile of the channel when it is absent, and removed with the source. `farmSource.resolve`, `farmLockFile`, and `extendAnalysisFarm` (`cli/src/modules/harness/runtime.ts:1006`, `:1155-1157`, `:1307`) take that farm id. The sandbox gate of a source checks the image, the store, the transfers, and the farm of the source, with no input count (`cli/src/server/sandbox_gate.ts:233-241`). The usage recorder writes `scope_kind = 'source'` and `scope_id = sourceId` (`cli/src/modules/harness/usage_recorder.ts:47-49`). The source list reads these rows and shows the model cost of the profile of each source. The grain `dataProfile` of the usage view of an analysis (`cli/src/api/usage.ts:49-52`) goes, because no analysis profile runs. |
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
- The sources of the project in place of the inputs of the analysis: the name, the path, the kind, the
  staged count and size, the state (`staging` with its progress, `ready`, `unreachable`, `refused`), the
  counts of the last pass (the paths of its report in the view of one source), the size alert, the state of its profile, and the model cost of its
  profile. A `refused` source names the rule that refused it. Each client shows each path with each
  control character, line or paragraph separator, and bidi format character written as `\u{hex}`, and
  each other character as it is, with no quotes: the class of the name rule, through one function in
  `src/lib/`. `printable` (`cli/src/lib/env.ts:435-445`) is not that function, because it quotes the
  value and escapes each character outside ASCII, thus `données` would show as `"donn\u{e9}es"`. A
  project above 64 sources tells that only the 64 newest mount.
- A file reference with `fromAnalysis` (H7) shows the name of that analysis beside the file and opens
  the file in that analysis. A file of the own analysis and a project file show no mark.

Refuse:

- A "no project" choice: no row in a picker, and 400 from the route.
- A move of an analysis with work: the TUI and Flamme show the busy reasons of the 409.
- A delete of a project with analyses: the TUI and Flamme show "Move or delete its N analyses first."
  from the 409 and offer no other action.
- A source that decision 3 refuses: the add shows the reason, and adds nothing.
- A 65th source: the add shows the message of the 409 `too_many_sources`, which asks for the folder.
- An open of a file that is not in the document list (decision 6): the TUI reveals it in the file
  manager, and runs nothing. This covers `html`, `svg`, `csv`, and `xlsx` (a decision of the user), thus
  a chart card, whose file is an HTML shell, is revealed too, and the person opens it from there.
- A join of an analysis on another file system: the TUI and Flamme show the message of the 409
  `other_file_system`, which names the folder of the project on the other volume.
- A write into a project file or into a sibling: the harness refuses it, and nothing in the TUI or in
  Flamme offers it.

Each new block of the TUI (the source states, the size alert, and "from <analysis>") is an addition to
the design gallery, thus the implementation asks the user before it adds the block
(`cli/CLAUDE.md`, "Design gallery").

### 8. PROV

`prov_bridge` (`cli/src/modules/harness/prov_bridge.ts:87-89`) keeps the canonical path
`/project/{sourceId}/{path in source}` of a project input with `source: "project"`, and it strips the
root `/{siblingId}/` of a sibling read and names the producing analysis in `analysisId` (P1). The bus
events `prov.input_added` and `prov.input_removed` go: an attach belongs to a project, not to the PROV
document of one analysis. The PROV document of an analysis records the project files that its runs
read.

### 9. The agent and the commands

- `manage_inputs` becomes `manage_sources`: it lists and attaches the sources of the project of the
  analysis. It asks the person before each attach, also of a path in the folder of the analysis, shows
  the real path and the copy warning in the request (decision 3), and offers no "always" grant. It has
  no `allowCopy` round trip: that round trip was the only question of an add in the folder of the
  analysis (`cli/src/modules/harness/inputs_tool.ts:81-86`), and the approval now covers the copy. It detaches nothing: a
  detach removes files from each analysis of the project, thus only the person does it. Thus the agent
  cannot widen what each analysis of the project reads with no question.
- `inflexa source ls|add|rm|refresh [--project <p>]` replace `inflexa inputs`, and `inflexa profile`
  goes: a refresh retries a failed profile (decision 5). Without `--project`, a command uses the
  project of the nearest folder at or above its working folder that has a marker, the walk of the
  resolve of the other commands. A folder with no such project gets a refusal that asks for
  `--project`, and the command makes no project. `source rm` matches a source by its stored path or by
  the real path of its argument, and it removes a source whose disk is gone.
- `inflexa run --plan` (dev) stages nothing. It uses the staged sources of the project as they are.
- The agent policy of each command (`cli/CLAUDE.md`, "Agent command policy"), from the decision of
  2026-12-15: the agent can list the sources and attach a source that the person named, and it does
  not change the project of an analysis.
  - `source ls` is `auto`, with `--project` and `--json` in `safeFlags`.
  - `source add` is `blocked`: the agent attaches through `manage_sources`, which shows the real path.
  - `source rm` is `blocked`: a detach is an act of the person.
  - `source refresh` is `approval`: it writes staged files and can start a profile.
  - `analysis set-project` becomes `blocked`, because a move gives each analysis of the target project
    read access to the moved analysis, and its grant today covers the whole subcommand
    (`cli/src/cli/index.ts:621-631`).
  - `relocate` becomes `blocked` (today `approval`, `cli/src/cli/index.ts:1324-1339`), because its
    `--from/--to` form rewrites the path of a source, thus what each analysis of the project reads,
    and an approval of a path repair does not show that. `prune` stays `approval`: it deletes the
    analyses of dead anchors, and it widens no read.

### 10. Native Windows (card C27)

The CLI must work on native Windows and on WSL (a decision of the user, card C27). WSL is Linux. A
source under `/mnt/c` is on `drvfs`, another file system than the sources dir of WSL, thus a pass copies
it, and the attach shows the copy warning. The person can keep the data in the file system of WSL, or
use the CLI of Windows. The rest of this section is native Windows (`win32`).

- **The canonical form of a path.** A path that the CLI stores has one of two forms, and one function
  of `src/lib/paths.ts` gives the form and the canonical text of a path (`canonicalPath`):
  - POSIX: absolute, `/` separators, no trailing `/` except the path `/`, no empty, `.`, or `..` segment.
  - win32: a drive path `X:\...` with an upper-case drive letter, or a UNC path `\\server\share\...`;
    `\` separators; no `/`; no trailing `\` except the drive root `X:\`; no empty, `.`, or `..`
    segment; no device prefix (`\\?\`, `\\.\`).

  The form comes from the text of the path, never from `process.platform`. Thus migration 14 and the
  relocate read a stored path in its own form, and each win32 rule runs in the tests of each platform.
  The `CHECK` of `sources.path` accepts each form. The key stays the real path: `realpath` gives the
  case of the disk, resolves a junction, a symbolic link, and an 8.3 short name, and gives the UNC form
  of a mapped network drive. Thus one location has one key, also on a file system that ignores case.
  A lookup with a path that the person typed (`inflexa source rm <path>`) resolves it first; when it
  does not resolve (an absent disk), it compares with the stored paths with no regard to case on win32.
- **The root rule.** On win32 each drive root and each UNC share root (`\\server\share`) is a root,
  refused with the rule `root_or_home`, because the folder above the home folder reaches only the drive
  of the home folder. The identity of a folder is `(dev, ino)` of a `bigint` `stat` on each platform,
  because an NTFS file id can pass 2^53 and a `number` loses its low bits.
- **The agent attach.** On win32 the real path of an agent path is compared with the joined path with
  no regard to case, because `realpath` gives the case of the disk. Each other difference (a junction,
  a link, an 8.3 name) still refuses the attach with `not_real_path`.
- **The relocate.** A prefix is canonical in its own form. A root of either form is refused with
  `root_prefix`. The boundary of the prefix uses the separator of its form: the range
  `[prefix || sep, prefix || next(sep))`, where `next('/')` is `0` and `next('\')` is `]`. The compare
  is the binary compare of SQLite, thus the person gives the prefix in the case that `inflexa source ls`
  shows; a prefix in another case moves nothing, and the command says that no anchor and no source is
  under it. The temporary prefix stays `/.inflexa-relocate-{UUIDv7}`, which the POSIX form of the
  `CHECK` accepts with a win32 rest.
- **Migration 14.** A stored path in the win32 form resolves with `path.win32`: an anchored input
  `data\x.csv` against the cached path `C:\trial` gives `C:\trial\data\x.csv`, and the name of a folder
  project is the `win32` base name of its cached path. A raw win32 input stays raw. Each path that is
  in neither form is skipped and logged, the same as today.
- **Staging.** The pass uses the `realpath` rule of the harness (`confined-open.ts`), a check of the
  real path before the open, because win32 has no `O_NOFOLLOW` and no path of a descriptor. A junction
  and a symbolic link count as a link of the walk, because `lstat` reports both as a symbolic link.
  The names of `IGNORED_WALK_DIRS` match with no regard to case. The record keys keep `/`, because the
  sandbox mounts `files/` in Linux, and the pass joins a key to the disk with the separator of the OS.
  - **Hard links.** `fs.link` calls `CreateHardLinkW`, which needs no right beyond the write access to
    the root, and works on NTFS inside one volume. A symbolic link needs the privilege
    `SeCreateSymbolicLinkPrivilege` or the developer mode, and a junction links only a folder; a bind
    mount follows neither, thus the CLI makes neither. A source on another volume, or on a file system
    with no links (FAT, exFAT), is copied, and the attach shows the copy warning.
  - **No modes.** win32 sets no mode. A mode maps to the read-only attribute only. The attribute
    belongs to the file, thus to the file of the person through each link, and a read-only staged file
    refuses the replace by a rename and the remove. The privacy of the sources dir comes from the ACL of
    `%LOCALAPPDATA%`, the parent of the data root on win32, which gives access to the user, `SYSTEM`,
    and the administrators only.
  - **A file in use.** A rename onto a staged file that another process holds, and an open of a source
    file that another process locks, fail with `EBUSY` or `EPERM`. The pass counts each as a file that
    could not stage, keeps its record with no hash, and tries it again at its end and at the next pass.
- **The opener.** Task 4.8 as designed: `ShellExecuteW` through `bun:ffi`, never `cmd /c start`. Each
  reveal on win32 and WSL gives the path, and opens no Explorer view (decision 6).
- **The tests.** The forms, the `CHECK`, migration 14 of win32 rows, the relocate of win32 prefixes, the
  string rules, and `pinnedFolder` read no platform, thus they run in each CI job. The facts of Windows
  itself (the `realpath` of a mapped drive and of a junction, the `lstat` of a junction, the rename onto
  a file in use, `ShellExecuteW`) run in a test file that runs only on win32. A CI job on Windows waits
  for the decision of the user (card C31).

## Schema and migration

The connection sets `foreign_keys = ON` (`cli/src/db/primary.ts:21`) before `runMigrations`
(`cli/src/db/primary.ts:26`). Thus each step below runs with the foreign keys on, in one transaction.

### Migration 14, the SQL part

```sql
ALTER TABLE projects ADD COLUMN anchor_id TEXT REFERENCES anchors(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX uq_projects_anchor ON projects(anchor_id) WHERE anchor_id IS NOT NULL;
CREATE TABLE sources (
    id TEXT PRIMARY KEY CHECK (id <> 'project'),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    path TEXT NOT NULL UNIQUE CHECK (
        (substr(path, 1, 1) = '/'
         AND (path = '/' OR (substr(path, -1) <> '/' AND instr(path, '//') = 0
             AND instr(path || '/', '/./') = 0 AND instr(path || '/', '/../') = 0)))
        OR (instr(path, '/') = 0
            AND instr(path || '\', '\.\') = 0 AND instr(path || '\', '\..\') = 0
            AND ((path GLOB '[A-Z]:\*' AND instr(substr(path, 3), '\\') = 0
                  AND (length(path) = 3 OR substr(path, -1) <> '\'))
              OR (path GLOB '\\[^\?.]*\?*' AND instr(substr(path, 2), '\\') = 0
                  AND substr(path, -1) <> '\')))
    ),
    is_dir INTEGER NOT NULL CHECK (is_dir IN (0, 1))
);
CREATE TABLE source_states (
    channel TEXT NOT NULL CHECK (channel IN ('production', 'development')),
    staged_bytes INTEGER NOT NULL DEFAULT 0 CHECK (staged_bytes >= 0),
    profile_pending INTEGER NOT NULL DEFAULT 0 CHECK (profile_pending IN (0, 1)),
    refused_rule TEXT CHECK (refused_rule IS NULL OR refused_rule <> ''),
    source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
    PRIMARY KEY (source_id, channel),
    CHECK (refused_rule IS NULL OR profile_pending = 0)
) WITHOUT ROWID;
CREATE INDEX idx_source_states_pending ON source_states(channel) WHERE profile_pending = 1;
CREATE TABLE source_reports (
    report TEXT NOT NULL CHECK (json_valid(report)),
    source_id TEXT NOT NULL,
    channel TEXT NOT NULL,
    PRIMARY KEY (source_id, channel),
    FOREIGN KEY (source_id, channel) REFERENCES source_states(source_id, channel) ON DELETE CASCADE
);
CREATE TABLE project_sources (
    attached_at INTEGER NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
    PRIMARY KEY (project_id, source_id)
) WITHOUT ROWID;
CREATE INDEX idx_project_sources_source ON project_sources(source_id);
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
- A source path has one canonical form: absolute, no trailing `/` except the path `/`, no empty
  segment, and no `.` or `..` segment. `UNIQUE` keeps one source for each location only when each writer
  stores that form, thus the `CHECK` refuses each other form. It reads no disk, thus the case and the
  symbolic links stay the work of the real path (decision 3). `/` passes, because a migrated input can
  name it, and its first pass refuses it. A segment that starts with a dot passes, because a migrated
  input can hold one, and the temporary prefix of `relocateAnchors` is one. Probe: `/a/`, `//a`,
  `/a//b`, `/a/./b`, `/a/.`, `/a/../b`, `/a/..`, `a/b`, and the empty string fail with
  `SQLITE_CONSTRAINT_CHECK`. `/`, `/a/.env`, `/a/..b`, `/a/.../b`, and
  `/.inflexa-relocate-{uuid}/x` pass.
- `is_dir` is the kind of the path at its attach. Only `attachSources` writes it: its upsert writes the
  kind of each attach, also for a path that is a source already. No pass writes it. A pass whose source
  path is now of the other kind shows `unreachable` and keeps the staged files (decision 5), until a new
  attach of the path writes the new kind. The migration reads no disk, thus it keeps the `is_dir` of
  the first input at a path in the order of its read (step 5).
- `source_states` holds the state of a source in one build channel. Each channel has its own sources
  dir, its own Postgres, and its own roots (decision 4), and the channels share `agent.db`
  (`cli/src/lib/env.ts:658`). Thus a state column in `sources` would mix the staged bytes and the
  pending profile of two roots. The two channel values are the two answers of `isDevelopmentBuild`
  (`cli/src/lib/env.ts:342-344`). The primary key leads with `source_id`, thus it serves the cascade
  from `sources` and the join of the source list with no other index. The table has no identity group,
  thus its columns are the core data and then the foreign key (`cli/CLAUDE.md`, "Column and field
  ordering").
- The first write of a pass in a channel makes the row of that channel: the pending mark at the start
  of the pass, or the refusal (section "Queries and mutations"). The migration makes no row. Thus a row
  of the channel with `refused_rule` NULL means that a pass passed the rules and made `files/`. The view
  of decision 6 tests that row, and no folder.
- `refused_rule` names the rule of decision 3 that refused the source at the last pass of the channel,
  and is NULL when the rules passed. The `SourceRule` union of the source rules holds its value set, not
  a `CHECK` list. SQLite changes a `CHECK` only with a rebuild of the table, and each new rule would need
  one. The table `CHECK` keeps a refused source without a pending profile, thus the trigger and the
  start sweep never meet a refused source. Probe: a refused row with a pending mark, a row with the
  rule `''`, and a row of the channel `staging` each fail with `SQLITE_CONSTRAINT_CHECK`.
- `idx_source_states_pending` serves `listPendingProfiles` of the start sweep. It holds an entry only
  while a mark is set, thus the read follows the count of the marks, not the count of the sources:
  0.17 ms for 3,326 marks in 335,011 rows, and 8.4 ms for a scan of the same rows with no index. Only a
  write of `profile_pending` changes it (`markProfilePending`, `clearProfilePending`,
  `writeSourceRefused`), each 0.004 ms more with its commit. `writeSourceState` writes no column of the
  index.
- `source_reports` holds the report of the last pass of a source in one channel (decision 5): the
  counts, and at most 100 paths of each kind. It is not a column of `source_states`, because the view,
  the source list, and the start sweep read that row, and a report in the row makes each of them read
  the report too. With a report of 7,079 bytes in each of 335,011 rows, on the round-4 DDL (the report
  in `source_states`, no index of the attach): `listViewSources` of 5,000 links 70.1 ms,
  `listPendingProfiles` 47.9 ms (a scan of 2.8 GB), and a page of 100 sources at offset 4,800 98.7 ms.
  On the DDL above, with the same reports: 2.85 ms, 0.17 ms, and 0.73 ms. `source_states` then holds
  21 MB.
- The foreign key of `source_reports` names the row of `source_states` of the same source and channel.
  Thus a report exists only beside its state, and the delete of a source deletes its states and then
  their reports by the cascade. `json_valid` refuses a report that is not JSON. The table keeps its
  rowid, because SQLite advises `WITHOUT ROWID` only for a row below about a twentieth of a page. With
  the 7 KB report, in one run, the page of 100 sources took 1.81 ms at offset 0 and 2.05 ms at offset
  4,800 as `WITHOUT ROWID`, and 0.38 ms and 0.70 ms as a rowid table with its unique index on
  `(source_id, channel)`. Probe: a report `{counts`, a NULL report, and a report with no row of
  `source_states` in its channel fail with `SQLITE_CONSTRAINT_CHECK`, `SQLITE_CONSTRAINT_NOTNULL`, and
  `SQLITE_CONSTRAINT_FOREIGNKEY`. The delete of a source with a state and a report in each channel
  leaves no row of either.
- `attached_at` of `project_sources` is the time in ms of the first attach of the source to the project.
  A later attach of the same source keeps it, and a merge of two sources keeps the earlier time
  (`relocateAnchors`). Thus a repeated attach changes no order, and the sources that mount change only
  with a new source or a detach. The view and the source list order by `attached_at DESC, source_id
  DESC`: the newest attach first, with the id to break a tie. The harness mounts at most 64 sources, the
  first in the order of the view (harness `project-read-view`).
- No index serves the order of the attach. The view names each source of the project (section
  "Queries and mutations"), thus it reads each link in any case, and the limit of 64 keeps a project
  small. The view sorts the links that it read on the primary key: 0.022 ms at 60 links, and 2.85 ms at
  5,000 links, a project that only the migration can make. An index `(project_id, attached_at,
  source_id)` gave 0.019 ms and 2.25 ms, and 0.24 ms against 0.75 ms for the page of 100 sources at
  offset 4,800. Each link that the migration or an attach writes also writes that index: in three
  alternate runs at the largest seed, migration 14 took 2,701 ms to 2,822 ms without it and 3,006 ms to
  3,207 ms with it. Thus it does not pay for its write.
- The limit of 64 is no trigger: the migration keeps each source of a project, also above 64, and a
  refusal must give the counts to the route. The `IMMEDIATE` transaction of the attach holds it.
- `legacy_input_moves` marks each analysis whose old `data/inputs` tree can still be in its workspace.
  The `INSERT ... SELECT` marks each analysis that exists at the migration, in one statement. The
  legacy move deletes the row of an analysis by its primary key after it moved the tree, or after it
  found the marker of the analysis and no tree (decision 2). An analysis made after the migration gets
  no mark, because nothing stages into `data/inputs` (decision 5). A delete of an analysis deletes its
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
start of the process and the bind. The process that holds the lock copies and migrates 361 MB in about
3.8 s (the table below). When the copy and the migration take more than 30 s, the server still ends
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
   disk (3.8 s for 361 MB here), and then the second process of such a start fails with this message.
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
2. For each home, make a project. The id is `randomUUIDv7()`. The name comes from the name rule of
   decision 1, which lives in `src/lib/`, because `src/db/` imports no module. The rule applies to the
   base name of `cached_path`, or to the empty string when the anchor row is gone, in this order: remove
   the characters, cut to 248 code points, trim, then `Project` when nothing is left. Thus a cut never
   leaves a trailing space. The `anchor_id` is the anchor, or NULL when the anchor row is gone.
3. For each home, run `UPDATE analyses SET project_id = ? WHERE anchor_id = ? AND (project_id IS NULL OR
   NOT EXISTS (SELECT 1 FROM projects p WHERE p.id = analyses.project_id))`.
4. Give a home, in one statement, to each project with no home whose analyses are all in one anchor
   that has a row and no folder project, when that anchor holds no analysis of another project:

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
5. Read the inputs with the `created_at` and the project of their analysis, and the `cached_path` of
   their anchor (`LEFT JOIN anchors`). Resolve the absolute path of each input with
   `path.posix.resolve`, which reads no disk: an anchored input against `cached_path`, an input with no
   anchor alone. Thus each result has the canonical form of the `CHECK` of `sources.path`. Skip, count,
   and log at the level `warn`:
   - an anchored input whose anchor row is gone, or whose `cached_path` is not absolute: its absolute
     path is unknown
   - an input with no anchor whose path is not absolute, for example a raw `.`: only a hand edit makes
     one

   An anchored `.` resolves to the folder of its anchor, and it becomes a source of that folder. Each
   other input becomes a source. The migration applies no source rule: the rules compare the identity
   `(st_dev, st_ino)` of a folder on the disk (decision 3), and a migration reads no disk. The first pass
   of the source applies each rule and writes `refused_rule`. Before that pass, the source list applies
   the string rules of decision 3 to the stored path. Insert one `sources` row for each distinct path,
   with a `randomUUIDv7()` id and the `is_dir` of the first input at that path in the order of the read,
   and one `project_sources` row for each distinct pair of a project and a source.
   Its `attached_at` is the greatest `created_at` of the analyses of that project with an input at that
   path. Thus the inputs of the newest analysis of a project come first in its view:

   ```sql
   INSERT INTO project_sources (attached_at, project_id, source_id) VALUES (?, ?, ?)
   ON CONFLICT (project_id, source_id) DO UPDATE SET attached_at = MAX(project_sources.attached_at, excluded.attached_at);
   ```

   The step makes no row of `source_states` or of `source_reports`. Then one statement reads each
   project above 64 links, and the
   runner logs each one at the level `warn` with its id, its name, and its count. The migration keeps
   each such link, and the view mounts the newest 64 that a pass staged:

   ```sql
   SELECT p.id, p.name, c.n
   FROM (SELECT project_id, COUNT(*) AS n FROM project_sources GROUP BY project_id HAVING COUNT(*) > 64) c
   JOIN projects p ON p.id = c.project_id;
   ```
6. Run `DROP TABLE analysis_inputs`.

`uniqueProjectName` reads the taken names in one statement: `SELECT name FROM projects WHERE name = $b
OR (name >= $b || ' (' AND name < $b || ' )')`. The plan is `MULTI-INDEX OR` on
`sqlite_autoindex_projects_2`, with a range on the second arm. A `GLOB` or `LIKE` form is wrong, because
a folder name can hold `*`, `?`, `[`, `%`, or `_`.

The loops of steps 2, 3, and 5 run in the process, with prepared statements and no round trips. The
UUIDv7 rule of the house forces code for each new row. Step 4, the marks of `legacy_input_moves`, and the
read of the projects above 64 links are one statement each.

### Why the order is correct under foreign keys

- The `INSERT` into `legacy_input_moves` reads `analyses`, thus each mark has its parent.
- Steps 1 to 4 come before step 5, because step 5 reads `analyses.project_id`, and only step 3 makes it
  valid.
- Step 2 inserts the parent row before step 3 writes the child reference, thus each `UPDATE` finds its
  parent. The SQLite foreign keys are immediate, thus the order matters inside the transaction too.
- Step 2 writes `anchor_id` NULL for a home whose anchor row is gone, and step 4 gives a home only to
  an anchor that has a row (the `EXISTS` on `anchors`), because a value would fail the foreign key of
  `projects.anchor_id`. Such a row exists only after an edit with the foreign keys off. The prototype
  of step 4 without that `EXISTS` failed with `SQLITE_CONSTRAINT_FOREIGNKEY` on a project whose only
  anchor row was gone.
- Step 5 inserts each `sources` parent before its link. Each resolved path has the canonical form, thus
  the `CHECK` of `sources.path` refuses none.
- Step 6 drops `analysis_inputs` last. No table refers to it, thus the drop deletes no other row.
- `analyses` is never rebuilt. Thus no cascade reaches its children.

Lock and duration: SQLite takes the write lock of the whole database for the transaction. A reader in
WAL mode keeps its snapshot. A writer in a different process waits up to `busy_timeout` 5000 ms
(`cli/src/db/primary.ts:19`). The copy before it holds a read transaction only. Measured with a
prototype of the runner steps 5 to 7 and the code step above, with the DDL above (bun 1.4.4, SQLite
3.54.0, WAL, foreign keys on, APFS, a warm page cache), on seeded databases with hand edits: analyses
whose anchor row or project row is gone, projects whose only anchor row is gone, raw and anchored `.`
inputs, a raw path with a trailing `/`, an anchored path with `..`, and one project of 200 links. Each
time is the range of 3 runs. The copy includes the read of the version of the partial file.

| Analyses (no project) | Inputs | `agent.db` | Copy | Migration 14 |
| --- | --- | --- | --- | --- |
| 2,008 (1,329) | 10,166 | 7.6 MB | 42 ms to 44 ms | 34 ms to 35 ms |
| 20,008 (13,321) | 60,809 | 66 MB | 208 ms to 222 ms | 387 ms to 406 ms |
| 100,008 (66,621) | 445,304 | 361 MB | 1,004 ms to 1,018 ms | 2,739 ms to 2,826 ms |

The size of `agent.db` in the seeds comes mostly from `llm_usage` (1,000,000 rows at the largest
size). The copy was 94 % of the file. At the largest size the migration:

- made 13,371 folder projects, and gave 3,325 homes in step 4
- made 335,011 sources and 336,840 links, 46 of the sources from anchored `.` inputs
- skipped 224 inputs whose anchor row was gone, and 46 raw `.` inputs
- logged the one project of 200 links

The `attached_at` of each link equaled the greatest `created_at` of the analyses of its
project that held its path (a check of the prototype). The read of the projects above 64 links, a scan
of `project_sources` inside the transaction, took 11.0 ms to 11.4 ms. `PRAGMA foreign_key_check` after
the migration gives only the `analyses` rows whose anchor row the seed removed, thus the migration adds
no violation. The write lock of 2.8 s at the largest size is under the busy timeout of a writer.

The repository has no down migrations (`cli/src/db/util.ts:87`).

### Queries and mutations

Each read-then-write transaction is `IMMEDIATE`, because a deferred transaction
(`cli/src/db/util.ts:37`) that reads and then writes fails with `SQLITE_BUSY_SNAPSHOT` in WAL mode, and
the busy timeout does not apply. `channel` below is the channel of the server process.

Each time below is the median of 21 runs with a warm page cache, on one schema: the database that
migration 14 with the DDL above made from the largest seed (335,011 sources). Thus it has no index of
the attach, the report in `source_reports`, and `idx_source_states_pending`. That database holds one
project of 10,008 analyses and 5,000 links, a production row of `source_states` for each source (1 %
refused, 1 % pending), and for each state row a report of 7,079 bytes (the counts and 100 skipped links
with their targets): 2.6 GB of reports. The plans are the same with and without `ANALYZE`.

| Function | Change | Access path |
| --- | --- | --- |
| `insertAnalysis` (`cli/src/db/primary_mutation.ts:84-91`) | `projectId` becomes `string`. One `IMMEDIATE` transaction. With a named project, it reads `SELECT 1 FROM projects WHERE id = ?` first and gives the ok value `null` when no row exists, which the route maps to `not_found`. The write lock of the transaction makes the read a guard: no other connection can delete the project before the commit. With no named project: the project of the anchor, else `uniqueProjectName`. Then the insert of a new project. With source paths, it then calls the body of `attachSources` (the cap check below and the two inserts) inside its own transaction, not a second copy of the statements: for a new folder project `current` is 0. A refusal of the cap rolls back the transaction and gives the ok value `{ type: "too_many_sources", current, requested }`, thus it writes no project, no analysis, and no source. Then the insert of the analysis. A foreign-key error that remains comes from the anchor (a prune between the anchor write and this transaction). It stays a `constraint_violation` of kind `foreign_key` (`cli/src/db/util.ts:63-85`), never `not_found` | primary key of `projects`, `uq_projects_anchor`, `sqlite_autoindex_projects_2`, then the paths of `attachSources` |
| `updateAnalysisProject` (`:97-104`) | `projectId` becomes `string`. One `IMMEDIATE` transaction: the same read of the project row, then the `UPDATE`. It gives `null` when the project row is gone, else the rows changed (0 when the analysis is gone) | primary keys |
| `deleteProject` (`:157-172`) | One transaction: `DELETE FROM project_sources WHERE project_id = ? RETURNING source_id`, `DELETE FROM projects WHERE id = ?`, then one orphan delete for the returned ids: `DELETE FROM sources WHERE id IN (SELECT value FROM json_each(?1)) AND NOT EXISTS (SELECT 1 FROM project_sources ps WHERE ps.source_id = sources.id) RETURNING id`. The `source_states` and `source_reports` rows of a deleted source go by the cascade. The foreign key of `analyses.project_id` is the guard, and its refusal maps to `project_not_empty`. No read comes first | PK prefix, `idx_analyses_project_activity`, `idx_project_sources_source`, PK of `source_states`, `sqlite_autoindex_source_reports_1` |
| `updateAnchorCachedPath` (`:61-65`) | No change: it writes only the anchor row. A passive heal rewrites no source path, because a new folder at the old path can hold the sources of another project (decision 4) | PK of `anchors` |
| `relocateAnchors(relocations, fromPrefix, toPrefix)` (new, `inflexa relocate`) | One `IMMEDIATE` transaction for the anchor rows and the sources, in the pair form and the bulk form (`cli/src/modules/anchor/backstop.ts:100-128`), which today write each anchor in its own transaction. The bulk form runs the statements of the sources also when no anchor is under the prefix, with an empty `?5`. Its five statements are below, "The relocate of the sources". It gives the counts and the ids of the merged rows | below |
| `getProjectOfAnchor` (new) | `SELECT ... FROM projects WHERE anchor_id = ?` | `uq_projects_anchor` |
| `listAnchorPathsOfProject` (new) | `SELECT DISTINCT n.cached_path FROM analyses a JOIN anchors n ON n.id = a.anchor_id WHERE a.project_id = ?`. An analysis whose anchor row is gone gives no path | a range on `idx_analyses_project_activity`, a read of each analysis row for `anchor_id`, a probe of the primary key of `anchors`, and a temporary B-tree for `DISTINCT` that holds at most one row for each analysis of the project. 10,008 analyses over 9,995 anchors: 6.9 ms. 2 anchors: 0.01 ms. The `IN (SELECT anchor_id ...)` form took 5.8 ms, but it gives a path once for each anchor, and two anchors can hold one `cached_path`, which has no `UNIQUE` |
| `attachSources(projectId, paths)` (new) | One `IMMEDIATE` transaction with a fixed count of statements, whatever the count of paths: the cap check below, then `INSERT INTO sources (id, created_at, updated_at, path, is_dir) SELECT r.value ->> 'id', ?1, ?1, r.value ->> 'path', r.value ->> 'isDir' FROM json_each(?2) r WHERE true ON CONFLICT (path) DO UPDATE SET updated_at = excluded.updated_at, is_dir = excluded.is_dir RETURNING id`, then `INSERT OR IGNORE INTO project_sources (attached_at, project_id, source_id) SELECT ?1, ?2, value FROM json_each(?3)` of the returned ids. The cap check and the two inserts are one function, the body, which `attachSources` runs in its transaction and `insertAnalysis` runs in its own. The caller mints an id for each path. An existing path keeps its id, and an existing link keeps its `attached_at`. The upsert writes the kind of this attach into `is_dir`, also for an existing path (section "Migration 14, the SQL part"). A refusal gives the ok value `{ type: "too_many_sources", current, requested }` and writes nothing. It writes no `source_states` row | a scan of `json_each` with a probe of `sqlite_autoindex_sources_2` for each path. 64 paths (14 existing, 50 new) into a new project: 2.1 ms with the cap check and the commit (p95 9.0 ms, a checkpoint) |
| `detachSource` (new) | One transaction: `DELETE FROM project_sources WHERE project_id = ? AND source_id = ?` (0 changes means 404), then the orphan delete above for that id | PK, `idx_project_sources_source` |
| `listSourcesOfProject(projectId, channel, { limit, offset })` (new) | The page sorts the links first, then joins the rows of the page only: `SELECT s.id, s.created_at, s.updated_at, s.path, s.is_dir, pg.attached_at, st.staged_bytes, st.profile_pending, st.refused_rule, json_extract(r.report, '$.counts') AS counts, json_extract(r.report, '$.unreachable') AS unreachable FROM (SELECT source_id, attached_at FROM project_sources WHERE project_id = ?1 ORDER BY attached_at DESC, source_id DESC LIMIT ?3 OFFSET ?4) pg JOIN sources s ON s.id = pg.source_id LEFT JOIN source_states st ON st.source_id = pg.source_id AND st.channel = ?2 LEFT JOIN source_reports r ON r.source_id = pg.source_id AND r.channel = ?2 ORDER BY pg.attached_at DESC, pg.source_id DESC`. The total: `SELECT COUNT(*) FROM project_sources WHERE project_id = ?`. The `LEFT JOIN`s keep a source with no pass in the channel. The page gives the counts of the report and its `unreachable` reason (a JSON null, a report with no key, and no report each give NULL), and no path of it, and `getSourceReport` gives the whole report. A form that joins before the sort puts each report of the project into the sorter: 33.3 ms at offset 4,800, with the same rows | a co-routine: a range on the PK of `project_sources` and a temporary B-tree for the order of the links; then for each row of the page a probe of `sqlite_autoindex_sources_1`, of the PK of `source_states`, and of `sqlite_autoindex_source_reports_1`. The outer order uses the order of the co-routine, with no second sort. A page of 60 links: 0.11 ms. A page of 100 of 5,000 sources (a migrated project): 0.36 ms at offset 0, 0.65 ms at offset 4,800, with 14,700 bytes of counts. In the same run the whole report gave 0.43 ms and 0.70 ms with 707,900 bytes, and a `counts` column before `report` gave 0.27 ms and 0.59 ms. A column saves less than 0.1 ms and holds a second copy of the counts, thus the page uses `json_extract`. The total: 0.08 ms |
| `listViewSources(projectId, channel)` (new, the view) | `SELECT s.id, s.path, s.is_dir FROM project_sources ps JOIN source_states st ON st.source_id = ps.source_id AND st.channel = ?2 AND st.refused_rule IS NULL JOIN sources s ON s.id = ps.source_id WHERE ps.project_id = ?1 ORDER BY ps.attached_at DESC, ps.source_id DESC`. A source with no row of the channel (no pass yet) or with a rule is not in the view. The view names each other source, with no limit: the harness mounts the first 64, states the count of the rest in the project map, and its read tools resolve each source of the view (harness `project-read-view`). Only a project that the migration left above 64 links names more than 64. No `stat` | a range on the PK of `project_sources`, a probe of the PK of `source_states` and of `sqlite_autoindex_sources_1` for each link, and a temporary B-tree for the order. 60 links: 0.023 ms. 5,000 links (a migrated project): 2.85 ms when each has a row (4,944 rows), 0.93 ms when none has a row of the channel |
| `getViewSource(sourceId, channel)` (new, the view of a source scope) | `SELECT s.id, s.path, s.is_dir FROM sources s JOIN source_states st ON st.source_id = s.id AND st.channel = ?2 AND st.refused_rule IS NULL WHERE s.id = ?1`. `null` means that the port rejects | PK of `source_states`, `sqlite_autoindex_sources_1`: 0.001 ms |
| `getSourceState(sourceId, channel)` (new, the start of a pass) | `SELECT st.staged_bytes, st.profile_pending, st.refused_rule, r.report FROM source_states st LEFT JOIN source_reports r ON r.source_id = st.source_id AND r.channel = st.channel WHERE st.source_id = ?1 AND st.channel = ?2`. `null` means the first pass of the channel | PK of `source_states`, `sqlite_autoindex_source_reports_1`: 0.002 ms |
| `getSourceReport(sourceId, channel)` (new, the detail of one source) | `SELECT report FROM source_reports WHERE source_id = ?1 AND channel = ?2`: the whole report, with its paths. `null` means no report in the channel. Only the detail of one source (`GET /api/v1/projects/:projectId/sources/:sourceId`) reads it | `sqlite_autoindex_source_reports_1`, then the row by its rowid: 0.003 ms for a report of 7,079 bytes |
| `markProfilePending(sourceId, channel)` (new, the pass) | `INSERT INTO source_states (channel, profile_pending, source_id) SELECT ?1, 1, id FROM sources WHERE id = ?2 ON CONFLICT (source_id, channel) DO UPDATE SET profile_pending = 1, refused_rule = NULL`. The pass calls it once, before its first change of a record or a staged file (decision 5), thus a stop after a change keeps the mark. It clears the rule, because the rules passed at the start of the pass. 0 changes means that the source row is gone, and the pass stops | covering `sqlite_autoindex_sources_1`, PK of `source_states`, the entry of `idx_source_states_pending`, and a probe of `sqlite_autoindex_source_reports_1` for the foreign key: 0.011 ms with the commit |
| `writeSourceState(sourceId, channel, state)` (new, the pass) | The last write of a pass that the rules passed, two upserts in one transaction: `INSERT INTO source_states (channel, staged_bytes, source_id) SELECT $channel, $stagedBytes, id FROM sources WHERE id = $sourceId ON CONFLICT (source_id, channel) DO UPDATE SET staged_bytes = excluded.staged_bytes, refused_rule = NULL`, then `INSERT INTO source_reports (report, source_id, channel) SELECT $report, source_id, channel FROM source_states WHERE source_id = $sourceId AND channel = $channel ON CONFLICT (source_id, channel) DO UPDATE SET report = excluded.report`. Both statements bind one object `{ $channel, $sourceId, $stagedBytes, $report }`, the named form of `primary_query.ts` (`{ $ref }`), thus no value depends on a position. Probe (bun:sqlite): that one object gave 1 and 1 changes, and 0 and 0 for a gone source. It does not write `profile_pending`: the mark comes before the first change, and only `clearProfilePending` clears it. 0 changes of the first upsert means that the source row is gone, and then the second writes no row | covering `sqlite_autoindex_sources_1`, PK of `source_states`, `sqlite_autoindex_source_reports_1`: 0.18 ms with the commit and a report of 7,079 bytes |
| `writeSourceRefused(sourceId, channel, rule)` (new, the pass) | The one write of a pass that the rules refuse: `INSERT INTO source_states (channel, profile_pending, refused_rule, source_id) SELECT ?1, 0, ?2, id FROM sources WHERE id = ?3 ON CONFLICT (source_id, channel) DO UPDATE SET profile_pending = 0, refused_rule = excluded.refused_rule`. It keeps `staged_bytes` and the report, because the staged files of an earlier pass stay. The table `CHECK` requires the clear of the mark | covering `sqlite_autoindex_sources_1`, PK of `source_states`, the entry of `idx_source_states_pending` |
| `clearProfilePending(sourceId, channel)` (new) | `UPDATE source_states SET profile_pending = 0 WHERE source_id = ? AND channel = ?` | PK, the entry of `idx_source_states_pending`: 0.010 ms with the commit |
| `deleteSourcesWithNoProject` (new, the sweep) | `DELETE FROM sources WHERE NOT EXISTS (SELECT 1 FROM project_sources ps WHERE ps.source_id = sources.id) RETURNING id`, one statement with the guard of a detach. Thus a concurrent attach either keeps the row or makes a new source. The `source_states` and `source_reports` rows go by the cascade. The sweep queues the cleanup of each returned id | a scan of `sources`, a probe of the covering `idx_project_sources_source` for each row, and the cascade probes for each deleted row. 10,000 sources: 1.5 ms with no orphan, 3.1 ms with 100. 335,000 sources: 68 ms with no orphan, 120 ms with 3,350 and a commit of 130 ms. A cold file: 500 ms and 970 ms at 335,000. Once at each start |
| `getSource(sourceId)` (new, the start of a pass) | `SELECT id, path, is_dir FROM sources WHERE id = ?`, with no state of a channel. `null` means that a detach or the sweep deleted the row, and the pass writes nothing | `sqlite_autoindex_sources_1`: 0.001 ms |
| `getProjectSource(projectId, sourceId, channel)` (new, the detail and the refresh of one source) | The columns of `listSourcesOfProject` for one link, in one statement on the primary key of `project_sources`. `null` when the project holds no link to the source, also when another project holds it | PK of `project_sources`, then the probes of the page: 0.007 ms |
| `listSourceRefsOfProject(projectId, limit)` (new, the open of a chat) | The sources linked to a project, at most `limit`, the newest attach first, with no state of a channel: the subquery of `listSourcesOfProject` with `LIMIT ?2`, then the join of `sources`. The open of a chat passes the 64 that mount | a range on the PK of `project_sources` and a temporary B-tree over the links of one project. No index of the attach: it saves 0.011 ms at 64 links, and costs 18.4 MB at 314,940 links |
| `countSourcesUnder(prefix)` (new, the dry run of a relocate) | `SELECT COUNT(*) FROM sources WHERE path >= ?1 AND path < ?1 \|\| '0' AND (path = ?1 OR substr(path, length(?1) + 1, 1) = '/')`: a range, then the test of the path boundary inside it. The caller refuses `/` and a prefix that is not canonical first | a range on the covering `sqlite_autoindex_sources_2`: 0.002 to 0.006 ms. The form with a top-level `OR` scans: 15 to 19 ms |
| `getProjectWithCount(ref)` (new, each route that names a project) | `SELECT ..., (SELECT COUNT(*) FROM analyses WHERE analyses.project_id = projects.id) FROM projects WHERE id = $ref OR name = $ref ORDER BY (id = $ref) DESC LIMIT 1`: the id first, then the name | a MULTI-INDEX OR on the PK and `sqlite_autoindex_projects_2`: 0.005 ms; the count reads `idx_analyses_project_activity`: 0.13 ms at 10,008 analyses |
| `listSourceIds` (new, the sweep) | The candidate ids go into one `SELECT id FROM sources WHERE id IN (...)` for each chunk of 500 | PK |
| `listPendingProfiles(channel)` (new, the sweep) | `SELECT source_id FROM source_states WHERE channel = ? AND profile_pending = 1`. The table `CHECK` keeps each refused source out | covering `idx_source_states_pending (channel=?)`: 0.17 ms for 3,326 marks in 335,011 rows, once at each start. A scan with no index took 8.4 ms |
| `listUsageTotalsByScope(scopeKind, ids)` | `listUsageTotalsByAnalysis` (`cli/src/db/primary_query.ts:532-553`) takes the scope kind as a parameter, and the analysis callers pass `analysis`. No copy of the query | `idx_llm_usage_scope (scope_kind=? AND scope_id=?)`, one probe for each id, with no temporary B-tree for the `GROUP BY`. 100 source ids with 50 rows each, at 1,005,000 rows: 0.54 ms. The index does not cover the token columns, thus each row also reads the table |
| `listProjectSiblings(projectId, analysisId, limit)` (new, the view) | `SELECT a.id, a.name, a.slug, a.last_activity_at, n.cached_path FROM analyses a JOIN anchors n ON n.id = a.anchor_id WHERE a.project_id = ?1 AND a.id <> ?2 AND NOT EXISTS (SELECT 1 FROM legacy_input_moves m WHERE m.analysis_id = a.id) ORDER BY a.last_activity_at DESC, a.id DESC LIMIT ?3`, with the limit 50 of the harness. A sibling with a mark stays out until its legacy move deletes the mark (decision 2). The port does no move and no `stat` | a backward range on `idx_analyses_project_activity`, a probe of the PK of `legacy_input_moves` and of `anchors` for each row, and no temporary B-tree. 10,000 analyses in the project: 0.047 ms with no mark, 2.6 ms when each is marked (the state right after migration 14, 0 rows) |
| `listAskedSiblings(projectId, analysisId, ids)` (new, the view) | The analyses among at most 50 asked ids that are other analyses of the project, with no mark and with an anchor row, newest activity first: `FROM json_each(?3) j CROSS JOIN analyses a ON a.id = j.value JOIN anchors n …`. `CROSS JOIN` fixes the order of the join, because the database has no statistics | a search of the PK of `analyses` for each id, and a sort of at most 50 rows. 0.024 ms |
| `listMarkedAnalysisIds(projectId, limit)` (new, the view) | `SELECT m.analysis_id FROM legacy_input_moves m CROSS JOIN analyses a ON a.id = m.analysis_id WHERE a.project_id = ?1 ORDER BY m.analysis_id LIMIT ?2`, with the limit 1001 | a scan of the marks of each project. 0.004 ms with no mark, 1.78 ms at 10,000 marks of other projects. Only migration 14 writes a mark, thus the cost only goes down |
| `listUnmarkedSiblingIds(projectId, analysisId, limit)` (new, the view) | The ids of item `listProjectSiblings`, with the limit 1000, for a readable set past 1000 marks | the plan of `listProjectSiblings`. 0.40 ms for 1001 ids, 2.6 ms when each is marked |
| `listLegacyInputMoves(afterAnalysisId, limit)` (new, the moves at the start of the server) | `SELECT m.analysis_id, a.slug, a.anchor_id, n.cached_path FROM legacy_input_moves m JOIN analyses a ON a.id = m.analysis_id JOIN anchors n ON n.id = a.anchor_id WHERE m.analysis_id > ?1 ORDER BY m.analysis_id LIMIT ?2`, in keyset pages of 1000. An empty page ends the read. The move compares `anchor_id` with the marker at `cached_path` | a range on the PK of `legacy_input_moves`, probes of `sqlite_autoindex_analyses_1` and of `anchors`, no temporary B-tree. 99,953 marks: 100 pages in 306 ms, the slowest page 4.8 ms |
| `listLegacyInputMovesOfProject(projectId)` (new, the moves at a chat open) | `SELECT a.id, a.slug, a.anchor_id, n.cached_path FROM analyses a JOIN legacy_input_moves m ON m.analysis_id = a.id JOIN anchors n ON n.id = a.anchor_id WHERE a.project_id = ?1`. At most one row for each analysis of the project | a range on `idx_analyses_project_activity`, probes of `anchors` and of the PK of `legacy_input_moves`. 10,008 analyses: 6.6 ms when each is marked, 3.9 ms with 1 % marked, 2.8 ms with no mark left |
| `deleteLegacyInputMove(analysisId)` (new, the legacy move) | `DELETE FROM legacy_input_moves WHERE analysis_id = ?` | PK |

The input functions `insertAnalysisInput` (`:118-128`), `deleteAnalysisInput` (`:135-140`),
`relocateRawInputPrefix` (`:198-220`), and the readers of `analysis_inputs`
(`cli/src/db/primary_query.ts:292-335`) go away with the table. `constraintOf`
(`cli/src/db/util.ts:69-85`) maps `SQLITE_CONSTRAINT_TRIGGER` with the message
`analyses.project_id must not be NULL` to the new kind `project_required`, and each other trigger
refusal stays `mutation_failed`.

**The cap of 64 sources.** The body of `attachSources` reads, inside the `IMMEDIATE` transaction of
its caller (`attachSources` or `insertAnalysis`) and before its writes:

```sql
SELECT (SELECT COUNT(*) FROM project_sources WHERE project_id = ?1) AS current, COUNT(*) AS requested
FROM (SELECT DISTINCT value AS path FROM json_each(?2)) r
WHERE NOT EXISTS (SELECT 1 FROM sources s JOIN project_sources ps ON ps.project_id = ?1 AND ps.source_id = s.id
                  WHERE s.path = r.path);
```

`requested` counts the distinct paths of the request that the project does not hold yet, thus a link
that exists does not count twice. When `requested` is above 0 and `current + requested` is above 64,
the function refuses. Thus a request of paths that the project holds passes at each `current`: a
project that the migration left above 64 accepts an attach of the sources that it holds, and refuses
each new one. The write lock of the transaction makes the read a guard: no other attach can add a link
before the commit. Probe on the migrated project `wide` of 200 links: three of its paths give `current`
200 and `requested` 0, an accept, and the same paths with one new path give `requested` 1, a refusal.
The plan is a scan of `json_each` with a temporary B-tree for `DISTINCT` (the paths of the request
only), a probe of `sqlite_autoindex_sources_2` and of `idx_project_sources_source` for each path, and a
count on the primary key of `project_sources`. 510 paths (250 linked, 150 sources of other projects,
100 new, 10 repeated) into a project of 5,000 links: 0.54 ms, with `current` 5,000 and `requested` 250.
6 paths into a project of 60 links: 0.008 ms.

**The relocate of the sources.** `relocateAnchors` refuses `/` as the old or the new prefix before its
transaction: it gives the ok value `{ type: "root_prefix" }` and writes nothing. Both forms of
`inflexa relocate` refuse such a prefix before the dry run and before any write, with the message
`relocate cannot move "/" or move a folder to "/"; name the folder that moved`. The statements below
do not hold for `/`: `under(c, '/')` tests the second character of `c`, thus it matches only the path
`/`. Probe without the refusal: `/` to `/data` moved only the source `/`, and `/data` to `/` made
`//x` in step 5, which the `CHECK` of `sources.path` refused with `SQLITE_CONSTRAINT_CHECK`.

The statements also need both prefixes in the canonical form of `sources.path`. Thus `relocateAnchors`
refuses a prefix that is not `path.posix.resolve(prefix)` before its transaction, with the ok value
`{ type: "non_canonical_prefix", prefix }`, and writes nothing. That test gives the answer of the
`CHECK` of `sources.path` for each probe path of the `CHECK`. The command resolves both prefixes with
`path.resolve` (`cli/src/client/commands/anchors.ts:33-34`), thus it gives canonical prefixes. The
function still refuses, because a route can give it any string. Probe without the refusal, with the
sources `/data`, `/data/x`, and `/a/y`: `/data/` to `/archive` moved no row, because `under(c, '/data/')`
tests the seventh character of `c`. `/data` to `/archive/` made `/archive//x` in step 5, and the
transaction rolled back with `SQLITE_CONSTRAINT_CHECK`, a `constraint_violation` with no message for
the person.

`relocateAnchors` runs these statements in one `IMMEDIATE` transaction. `?1` is the time, `?2` the old prefix, `?3` the new prefix, `?4` a temporary prefix
`/.inflexa-relocate-{randomUUIDv7()}`, and `?5` the JSON array of the anchor ids and their new paths.
`under(c, p)` stands for `c >= p AND c < p || '0' AND (c = p OR substr(c, length(p) + 1, 1) = '/')`, a range on
`sqlite_autoindex_sources_2` with the test of the path boundary. A form with a top-level `OR` scans the
whole index. For a prefix in the win32 form (decision 10), the separator is `\` and the bound is `]`, the
character after `\`: `c >= p AND c < p || ']' AND (c = p OR substr(c, length(p) + 1, 1) = '\')`. The
caller binds the separator and the bound of the form of the prefix.

1. `UPDATE anchors SET updated_at = ?1, cached_path = r.value ->> 'path' FROM json_each(?5) r WHERE
   anchors.id = r.value ->> 'id'`: each anchor of the relocate, in one statement.
2. Move each source at or under the old prefix to the temporary prefix: `UPDATE sources SET updated_at
   = ?1, path = ?4 || substr(path, length(?2) + 1) WHERE under(path, ?2)`.
3. Copy the links of each moved source whose target path is a source that did not move:
   `INSERT INTO project_sources (attached_at, project_id, source_id) SELECT ps.attached_at,
   ps.project_id, e.id FROM sources m JOIN sources e ON e.path = ?3 || substr(m.path, length(?4) + 1)
   JOIN project_sources ps ON ps.source_id = m.id WHERE under(m.path, ?4) ON CONFLICT (project_id,
   source_id) DO UPDATE SET attached_at = MIN(project_sources.attached_at, excluded.attached_at)`. A
   project that held both keeps the earlier attach, the rule of `attached_at`.
4. Delete the merged rows: `DELETE FROM sources WHERE under(path, ?4) AND EXISTS (SELECT 1 FROM
   sources e WHERE e.path = ?3 || substr(sources.path, length(?4) + 1)) RETURNING id`. Their links,
   their `source_states` rows, and the `source_reports` rows of those go by the cascade.
5. `UPDATE sources SET path = ?3 || substr(path, length(?4) + 1) WHERE under(path, ?4)`.

Why this is correct when one prefix holds the other: after step 2, no source outside the temporary
prefix is at or under the old prefix. The temporary prefix holds only the moved rows, because its UUIDv7
is new. Thus step 3 compares each target only with a source that does not move. When the new
prefix is under the old one (`/a` to `/a/b`), each source under the new prefix moved too, thus nothing
merges, and `/a/x` and `/a/b/x` become `/a/b/x` and `/a/b/b/x`. When the old prefix is under the new one
(`/a/b` to `/a`), `/a/b/x` merges into the source `/a/x`, which did not move, and `/a/b/b/x` becomes
`/a/b/x`. The map from a temporary path to its target is one to one. Step 4 removed each target that a
source outside held, thus step 5 meets no `UNIQUE` conflict in any row order. A merge never raises the
link count of a project, because the link to the merged row goes with it. The merged rows queue nothing:
their roots, records, and profiles become orphans, and the start sweep of each channel removes them
(decision 4).

Probe, beside the round-3 form of three statements:

- `/a/b` to `/a`, with `/a/b/x` (p1), `/a/b/b/x` (p1), and `/a/x` (p2), gives `/a/x` (p1, p2) and
  `/a/b/x` (p1). The round-3 form gave only `/a/x`, and p1 lost a source.
- `/a` to `/a/b`, with `/a` (p1), `/a/x` (p1), and `/a/b/x` (p2), gives `/a/b` (p1), `/a/b/x` (p1), and
  `/a/b/b/x` (p2). The round-3 form gave `/a/b` and `/a/b/b/x` (p1, p2).
- `/m/old` to `/m/new`, where p1 held `/m/old/x` from the time 100 and `/m/new/x` from 50, and p2 held
  `/m/old/x` from 200, gives `/m/new/x` with p1 at 50 and p2 at 200.
- A move of `/a/b` leaves `/a/bc/y`.

At 341,362 sources, with 6,250 sources under the old prefix (each with a state and a report of 7 KB),
100 merges, and 100 anchors, in 3 runs: the five statements 28 ms to 30 ms (step 2 17 ms to 18 ms,
step 5 7 ms to 8 ms), the transaction with its commit 32 ms to 34 ms. Steps 2 to 5 each take a range of
`sqlite_autoindex_sources_2`. Step 3 probes it for the target and probes `idx_project_sources_source`.
Step 1 probes the primary key of `anchors` for each element of `json_each`. No temporary prefix and no
report of a merged row stayed, and a source at `/m/oldx` stayed.

**The source list.** One page of `GET /api/v1/projects/:projectId/sources` runs a fixed count of
statements, whatever the page size:

1. `listSourcesOfProject`: the page and the total, two SQLite statements.
2. One call of the harness for the profile states of the ids of the page:
   `cortex_source_profiles WHERE source_id = ANY($1)`, probes of its primary key.
3. `listUsageTotalsByScope('source', ids)`: one SQLite statement.

The staged count and the staged size come from `staged_bytes` of `source_states` and the counts of
the report in `source_reports`. No read counts `cortex_source_files`, because a count reads each record of each source
of the page.

A source view of the list carries the counts of the report and no path of it. The counts are a fixed
set of integers, one for each reason of the walk and the totals, thus their size does not grow with
the source: 147 bytes in the seed, against 7,079 bytes for the whole report. The other field of
variable size that SQLite gives is the path of the source, at most `PATH_MAX` (4,096 bytes on Linux,
1,024 on macOS). Thus a page of 100 sources carries 14,700 bytes of counts, not 707,900 bytes of
reports, and the poll of the sidebar reads that page. The detail of one source gives the whole report
through `getSourceReport`. The state `refused` comes from `refused_rule` of the row of the channel. For a source
with no row of the channel, the server applies the string rules of decision 3 (a segment that starts
with a dot, the path rule of the harness, and a compare with the real paths of the protected folders
and of the folders above them) to the stored path, in the process. The rules of an identity need the
disk, and the first pass applies them.

**The reads of the start sweep in Postgres (harness H6).** `cortex_source_profiles` has the key
`source_id`, thus its ids need no `DISTINCT`: a scan of the key reads one entry for each source.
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
ANY($1)`, a batch accessor of H6 on the primary key `(source_id, path)`, and their profiles with one call
of `removeSourceProfiles` (H2, at most `SOURCE_PROFILE_REMOVAL_MAX_IDS`, 500). Thus a sweep after a
restore of SQLite makes one removal of profiles and one delete of records for each 500 orphan ids, not
one for each id.

Measured by the harness lane (task 3.5, `EXPLAIN (ANALYZE, BUFFERS)` on 1,000,000 records over 1,000
sources): a page of 1000 records (`readSourceFilePage`) is one range of the primary key, 0.06 ms to 0.14
ms. The loose index scan of the source ids (`listStoredSourceIds`) takes 6.7 ms for 1,000 ids and 0.57
ms for 100, against 42 ms for `SELECT DISTINCT source_id`. A delete of the records of 500 stored ids
(`deleteSourceFilesOfSources`) takes 97 ms, a sequential scan, because the 500 ids hold half of the
table; a delete of 5 ids takes 1.2 ms. A chunk of ids with no record gets a sequential scan by the
estimate (30 ms at 1,000,000 records). The sweep also removes the records of the source rows with no project
and of the roots with no row, which often hold no record. Thus such a chunk can cost that scan, once at the
start, and only after a stop that left orphans.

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
- [A folder source skips its symbolic links to files, which the retired staging followed] → A cost: a
  layout of links, common for sequence data, stages none of the linked files. The report of the pass
  names each skipped link and tells the person to name its target as a source. A link is skipped,
  because the walk opens each entry with `O_NOFOLLOW` (decision 5), and a followed link can leave the
  folder that the person named.
- [Each file that a person names is its own source] → Each one costs a pass at each chat open, a read of
  its records, a profile with its sandbox and model cost, and a package farm in each channel. The limit
  of 64 sources bounds this for each project, and its message asks for the folder, which is one source.
- [The migration widens what each analysis reads] → Each input of an analysis becomes a source of its
  project, thus each other analysis of that project reads it. That is model A. A refused input becomes
  a `refused` source that stages nothing, and the source list shows it with its rule.
- [Each migrated source starts a profile] → The first pass of each source triggers its profile, with
  its sandbox and model cost. It starts only at the first chat open of the project or a refresh.
- [A migrated project can hold more than 64 sources] → The migration keeps each input. The harness
  mounts the 64 newest that a pass staged, its read tools read each one, and the source list tells the
  person. Each new attach is refused until the person detaches sources or names their folder.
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
  can detach the source and attach it again.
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
- [win32 is not run in CI] → The rules of the forms run on each platform. The facts of Windows itself
  run only in a win32 test file, and no CI job runs it until the user decides card C31.
- [A chart card and an HTML report no longer open in one click in the TUI] → The person opens the
  revealed file from the file manager, or reads it in Flamme. A decision of the user: a browser runs the
  script of an `html` or `svg` file, and a spreadsheet the formulas of a `csv` or `xlsx` file.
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

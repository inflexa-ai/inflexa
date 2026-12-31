# move-backstop Specification

## Purpose
Explicit move/rename recovery addressed by filesystem path — `repair`, `relocate` (single pair and `--from/--to` prefix batch), and `prune` — plus a new identity for a copied folder (clone/fork resolution deferred).

## Requirements

### Requirement: Repair a marker's cached path

The system SHALL register `inflexa repair [<path>]` as a client of `POST /api/v1/anchors/repair`. The command SHALL resolve `<path>` (default cwd) against its own working folder and send the absolute path. The server SHALL read the marker at that path, look up its anchors row by id, update the row's `cachedPath` to the canonical path, and report the before and after paths. It SHALL report when the row already points there, and the command SHALL error clearly when the path has no marker or the id has no anchors row.

When the `cachedPath` of the row still holds the same marker, the path is a copy. The server MUST refuse the repair with 409 `conflict`, and it MUST NOT change the row. A repair of a copy gives the identity of the original to the copy, and then the original reads as the copy. The message MUST tell the user to run `inflexa` in the copy to give it a new identity. When the read of the `cachedPath` does not answer, the server MUST refuse the repair with 409 `conflict`, and it MUST NOT change the row.

#### Scenario: Repair self-heals the cached path

- **WHEN** `inflexa repair` runs in a marked directory whose anchors row has a stale `cachedPath`
- **THEN** the row's `cachedPath` is updated to the directory and the before/after is printed

#### Scenario: A repair of a copy is refused

- **GIVEN** a copy of a project folder, and the original still holds the same marker
- **WHEN** `inflexa repair` runs in the copy
- **THEN** it prints the refusal and exits non-zero, and the row still points at the original

#### Scenario: No marker errors

- **WHEN** `inflexa repair <path>` is run where `<path>` has no marker
- **THEN** it prints an error and exits non-zero

### Requirement: Relocate anchors by filesystem path

The system SHALL register `inflexa relocate [<fromPath> <toPath>]` re-pointing the single anchor tracked at `<fromPath>` to `<toPath>`, or `inflexa relocate --from <prefix> --to <prefix>` rewriting every anchor `cachedPath` under the prefix. Each relocate SHALL rewrite the path of each item at or under its old path, in its transaction, and the entry of each moved item stays. The `--from/--to` form SHALL rewrite the items under the prefix also when no anchor is under it, because a passive heal can move the anchor first, and an item can have no anchor above it. A passive heal of an anchor rewrites no item path (`project-sources`). Both forms SHALL refuse a root as the old or the new prefix (`/`, a drive root `X:\`, or a UNC share root `\\server\share`) before the dry run and before any write, with the message `relocate cannot move "/" or move a folder to "/"; name the folder that moved`, which names the root that the person gave. Both forms SHALL refuse a pair of prefixes of two path forms (one POSIX, one win32) before any write. The route `POST /api/v1/anchors/relocate` SHALL map the refusals `root_prefix`, `non_canonical_prefix`, and `mixed_prefix_forms` of the database function to 400 `validation_error` with a message that names the prefix. The backstop commands are addressed by **filesystem path, never by an analysis** — re-pointing a folder's identity is the anchor's job, and an anchor outlives any analysis homed in it. When the single-anchor target has no marker but the anchor expected one (`markerWritten: true`), it SHALL confirm before proceeding.

#### Scenario: Re-point a single anchor after a move

- **WHEN** `inflexa relocate /old/path /new/path` is run and an anchor is tracked at `/old/path`
- **THEN** that anchor's `cachedPath` becomes `/new/path` and the before/after is printed

#### Scenario: Warn when the target lacks an expected marker

- **WHEN** `<toPath>` has no marker for the anchor but the anchor had `markerWritten: true`
- **THEN** the command warns and only proceeds after confirmation

#### Scenario: Batch rewrite a moved prefix

- **WHEN** `inflexa relocate --from /old --to /new` is confirmed
- **THEN** all anchor cached paths under `/old`, and the paths of the items under them, are rewritten to `/new` and the changed counts are printed

#### Scenario: The root folder is refused as a prefix

- **WHEN** `inflexa relocate --from /data --to /` runs
- **THEN** the command exits non-zero with the message that names `/`, and no anchor and no item changes

#### Scenario: Empty prefix set is a no-op

- **WHEN** `--from` matches no anchor and no item
- **THEN** the command reports nothing to relocate and makes no changes

#### Scenario: A relocate after a passive heal moves the sources

- **GIVEN** the item `/data/trial/counts`, and the anchor of `/data/trial` that a passive heal moved to `/archive/trial`
- **WHEN** `inflexa relocate --from /data/trial --to /archive/trial` runs
- **THEN** the item has the path `/archive/trial/counts` and its entry, and no anchor changes

#### Scenario: Prefixes of two path forms are refused

- **WHEN** `inflexa relocate --from /data --to D:\data` runs
- **THEN** the command exits non-zero, and no anchor and no item changes

### Requirement: No change of a folder while its work runs

A step keeps the folder of its start, and the harness reads the root of the analysis again after it. Thus a change of the folder in between puts the results of the step in one folder and the later reads in the other. The routes of `repair` and of `relocate` (each form) SHALL refuse with 409 `busy` while a chat turn or a run of an analysis works or waits in a pause, or while a profile of the files of a project runs. They SHALL look at each project with an analysis that lives in a folder of the change, and `relocate` also at each project with an item or a download folder below the old path. Each analysis of such a project counts, because a sandbox mounts the folders of the siblings. An unreadable state of the runs or of the profiles SHALL refuse too. A profile SHALL NOT refuse a repair whose earlier folder is gone, or a relocate whose old path is gone, because then each folder below that path is gone too: a profile waits with no end for a model that does not answer, and a restart of the server continues it. A folder that does not answer in 2 seconds, or that gives another error than an absence, is not gone. The routes SHALL hold the locks of these projects from the check to the write. A dry run, and a repair that changes nothing, SHALL not be refused.

The message SHALL name the work and its analysis, or the project of the profile. It SHALL tell the person to wait, or to stop the work. No client can stop a profile, thus for a profile it SHALL only tell the person to wait. `details.reasons` SHALL hold the reasons, with `profile` for a profile.

A folder that a person moves with another program changes with no request. Its run can be stopped, because a stop reads no folder, and then the repair works.

#### Scenario: Work that runs during a relocate

- **GIVEN** the analysis `QC` in the folder `/work/a`, with a run in flight, and no file of its project below `/work/a`
- **WHEN** `inflexa relocate /work/a /data/a` runs
- **THEN** the route gives 409 `busy` with `Cannot relocate the folder: a run is in flight in the analysis "QC". Wait until it ends, or stop it. Then try again.`, and the results of the run stay in the folder that the later reads use

#### Scenario: Work that runs during a repair

- **GIVEN** the analysis `QC` whose folder moved, with a chat turn that waits in a pause
- **WHEN** `inflexa repair` runs in the new folder
- **THEN** the route gives 409 `busy`, and after the turn ended the repair works

#### Scenario: A profile that runs

- **GIVEN** a project with an analysis in `/work/a`, and a profile of its files that runs
- **WHEN** `inflexa relocate /work/a /data/a` runs
- **THEN** the route gives 409 `busy` with the reason `profile`, and tells the person to wait

#### Scenario: The earlier folder is gone during a profile

- **GIVEN** an analysis whose folder a person moved with the file manager, and a profile of the files of its project that waits for a model
- **WHEN** `inflexa repair` runs in the new folder
- **THEN** the repair works, and the profile goes on

#### Scenario: Each earlier folder is gone during a profile

- **GIVEN** a tree that a person moved with the file manager, and a profile of the files of a project in it that waits for a model
- **WHEN** `inflexa relocate --from <old tree> --to <new tree>` runs
- **THEN** the anchors and the items get their new paths. When a folder of the old tree is still there, the route gives 409 `busy`

#### Scenario: The folder moved while a run waits on it

- **GIVEN** a run of an analysis whose folder a person moved with the file manager
- **WHEN** the person stops the run, and then runs `inflexa repair` in the new folder
- **THEN** the stop works with the old folder gone, and the anchor points at the new folder

### Requirement: Prune dead anchors

The system SHALL register `inflexa prune` as a client of `POST /api/v1/anchors/prune`. The server SHALL select each anchor with `markerWritten: true` whose `cachedPath` no longer exists and which `resolveAnchor` cannot re-find. The command SHALL send the absolute folder of the client as `cwd`, and the search for a moved folder SHALL start there, never in the folder of the server. It SHALL NOT select an anchor that the search finds again. The command SHALL first send a dry run, list each selected anchor with its analysis count, and ask for confirmation. On confirmation it SHALL send the ids of the listed anchors, so an anchor whose folder goes after the preview is not taken.

The server SHALL keep an anchor when the busy gate of the local server reports work for one of its analyses, and SHALL report that anchor as skipped with the analysis and the reasons. For each other anchor, it SHALL reclaim the Postgres footprint of each analysis through the pool of its booted runtime, then delete the analyses, each with its erase from the provenance log (`prov-log`), and then the anchor. The purge SHALL precede each SQLite delete, because the SQLite rows carry the only copy of the analysis ids. When the runtime is not ready and a selected anchor holds an analysis, the server SHALL refuse with 503 `unavailable` and prune nothing.

A failed purge SHALL stop the prune before the first SQLite delete, and the message SHALL say that nothing was lost. The server SHALL ask the provenance log for each analysis if it takes the erase (`prov-log`), before the first purge. When one answer is an error, for example because of a damaged signing key, the server SHALL refuse the prune with 409 `conflict`, the analysis, and the reason, and it SHALL change nothing. Then the server SHALL empty the recorder and write the history of each analysis to `deleted-analyses` (`prov-bundle`), also before the first purge, because a prune is no decision against the history: the bundle of an analysis with an entry in the log, and the old signed document of each other one that has it. When one history cannot be written, the server SHALL refuse in the same way, and each analysis and each anchor stays. The message SHALL have the reason, and SHALL say that the person can delete that analysis with its files when the cause cannot be repaired. An analysis that another process deleted has no history: the prune SHALL purge nothing for it and continue. A history whose record still waits in memory, or whose signing key is damaged, cannot be written. An analysis with no history needs no key.

A prune SHALL remove each history that it wrote for an analysis that stays, because the analysis still has it: one whose delete did not start, and one whose delete stopped because the export is not its newest history. After each other error of a delete, the history SHALL stay, because the row can be gone. The answer SHALL give the place of each history that stays, and if it has a gap, also when the prune stops after a delete. The message SHALL NOT say that the analysis of such a history is deleted. The command SHALL print the folder of the histories and each analysis whose history has a gap. When the prune has no answer after 3 seconds, the command SHALL print one line that it still works.

The delete of each analysis SHALL compare the newest leaf with the last leaf of its bundle, or with "no entry" for an analysis that had none, and the old document with the exported one. Because the purge is idempotent, a second `inflexa prune` after the cause is fixed SHALL complete the prune.

The server MUST run the busy gate of each analysis again directly before its purge. A turn, a run, or a profile can start on an analysis while the purges before it run. When the gate reports work, the server MUST stop the prune with 409 `busy`. The answer MUST name the analysis and the work, and the server MUST delete no SQLite row. A second `inflexa prune` then keeps the anchor of that analysis.

#### Scenario: Prune offers to drop a gone folder's records

- **WHEN** an anchor's folder has been deleted and cannot be re-found
- **THEN** `inflexa prune` lists it with its analysis count and, on confirmation, deletes them

#### Scenario: Re-findable anchors are not pruned

- **WHEN** an anchor's folder moved but is still re-findable via reconciliation
- **THEN** `inflexa prune` does not list or delete it

#### Scenario: Pruning reclaims each analysis's Postgres footprint first

- **GIVEN** a dead anchor with two analyses that have conversations and runs
- **WHEN** `inflexa prune` is confirmed
- **THEN** the purge runs for both analysis ids before either SQLite row is deleted

#### Scenario: An analysis with work keeps its anchor

- **GIVEN** a dead anchor whose analysis has a chat turn that runs in the server
- **WHEN** `inflexa prune` is confirmed
- **THEN** that anchor and its analyses stay, and the command names the analysis and the work that holds it

#### Scenario: A server with no runtime prunes no analysis

- **GIVEN** a server whose runtime is not ready, and a dead anchor that holds an analysis
- **WHEN** `inflexa prune` is confirmed
- **THEN** the server refuses with 503 `unavailable`, and no anchor and no analysis row is deleted

#### Scenario: A failed purge leaves the prune retryable

- **GIVEN** a confirmed prune whose purge fails on one analysis
- **WHEN** the failure is reported
- **THEN** every SQLite row remains, and a second `inflexa prune` after the cause is fixed completes

#### Scenario: A damaged key and a prune

- **GIVEN** two dead anchors, an analysis of the second one that has an entry in the provenance log, and a damaged key file
- **WHEN** `inflexa prune` is confirmed
- **THEN** the server answers 409 `conflict` with that analysis and the message of the damaged key, no analysis is purged, and the two anchors stay

#### Scenario: Work that starts during the prune stops it before the purge of its analysis

- **GIVEN** a dead anchor with two analyses, and a chat turn that starts on the second analysis while the server purges the first one
- **WHEN** the prune reaches the second analysis
- **THEN** the server answers 409 `busy` with the analysis and the work, it does not purge the second analysis, and every SQLite row remains

#### Scenario: A prune keeps the history

- **GIVEN** a dead anchor with an analysis that has entries in the log, with one that has only an old signed document, and with one that has no history
- **WHEN** `inflexa prune` is confirmed
- **THEN** `deleted-analyses` has the bundle of the first analysis, the document of the second one, and nothing of the third one, and the analyses are gone
- **AND** the command prints the folder of the histories

#### Scenario: A first entry during a prune

- **GIVEN** a prune of an analysis that has no entry in the log
- **WHEN** its first entry comes after the check of the bundles
- **THEN** the prune stops at that analysis with the reason, and the analysis, its entry, and the anchor stay
- **AND** `deleted-analyses` has no history of it, also after a second try, and the message names no history

#### Scenario: A stopped prune and the history of another process

- **GIVEN** a prune that wrote the history of an analysis
- **WHEN** another process removes the exports of that analysis and writes its own history of it, and the prune then stops before the delete
- **THEN** the history of the other process stays, also after that process erases the analysis

#### Scenario: Another process deletes an analysis during a prune

- **GIVEN** a dead anchor with two analyses
- **WHEN** another process deletes one of them before its history is written
- **THEN** the prune deletes the other one and the anchor, and it purges and names only that one

#### Scenario: A history of a prune cannot be written

- **GIVEN** a dead anchor with two analyses that have entries, and a damaged entry of the second one
- **WHEN** `inflexa prune` is confirmed
- **THEN** the server answers 409 `conflict` with the second analysis and the reason, and no analysis is purged or deleted
- **AND** `deleted-analyses` has no history of this prune, also after a second try

#### Scenario: A prune that stops at a delete

- **GIVEN** a dead anchor with two analyses that have entries
- **WHEN** the delete of the first one is good, and the delete of the second one fails
- **THEN** the message names the folder of the histories, and the analyses whose history has a gap

#### Scenario: A folder that comes back during a prune

- **WHEN** an anchor of a prune gets a new path before the purge of its analyses
- **THEN** its analyses stay, and `deleted-analyses` and the answer have no history of them

#### Scenario: A damaged key and an old document

- **GIVEN** a dead anchor with an analysis that has an old signed document and no entry in the log, and a damaged key file
- **WHEN** `inflexa prune` is confirmed
- **THEN** the server answers 409 `conflict` with that analysis and the message of the damaged key, and the anchor stays

### Requirement: Copied folders get a new identity; clone/fork resolution is deferred

A copied folder SHALL be detected (`classifyMarkerSighting` → `copy`, surfaced as a `copy` context) and SHALL NEVER be auto-resolved or auto-merged into the original. The server MUST give a copy a new identity through `POST /api/v1/anchors/new-identity` with the absolute folder of the copy, per `anchor-resolve`. A folder that is not a copy MUST get 409 `conflict`. The default command MUST name the copy and its original, and ask to give the copy a new identity. When the user agrees, the command MUST send that request and then resolve the folder again. The clone or the fork of the analyses of the original is deferred (marked `TODO(extend)`).

#### Scenario: Copy is detected and surfaced, never merged

- **WHEN** a copied folder is encountered
- **THEN** it is reported as a copy of its original, and the command asks to give it a new identity, with the original anchor's records untouched

#### Scenario: A copy gets its own identity

- **WHEN** the user agrees to a new identity for a copy
- **THEN** the copy has a new marker id and anchors row, the original keeps its own, and the command resolves the copy as a folder with no analysis

#### Scenario: Clone/fork resolution not yet built

- **WHEN** the copy-resolution path is reached
- **THEN** no clone or fork is performed automatically (the capability is deferred behind a `TODO(extend)` marker)

### Requirement: A prune holds the locks of its projects

A prune that is not a dry run MUST hold the lock of the project of each analysis that it deletes, from its busy check until the SQLite rows are gone. Thus no other write for such an analysis lands after its purge. The prune MUST take the locks in the order of all other holders, one time.

#### Scenario: A write waits for a prune

- **GIVEN** a prune of two anchors whose analyses are in two projects
- **WHEN** a write for an analysis of each project asks for the lock during the purge
- **THEN** each write gets the lock after the prune, and finds no analysis

### Requirement: A prune looks again under the locks

After it has the locks, a prune MUST look at its anchors one time again. An anchor MUST stay when its recorded folder changed, when the folder is there or does not answer, or when it holds an analysis of a project that no lock covers. This look MUST run no search and MUST end at a deadline, because each locked project waits for it.

#### Scenario: A folder that comes back during the wait

- **GIVEN** a prune that waits for the lock of a project
- **WHEN** the folder of the anchor comes back before the lock is free
- **THEN** the prune purges nothing and keeps the anchor

#### Scenario: A folder that does not answer under the locks

- **GIVEN** a prune that waits for the lock of a project
- **WHEN** a mount stops to answer before the lock is free
- **THEN** the prune ends, and it frees its locks

#### Scenario: An analysis that moves during the wait

- **GIVEN** a prune that waits for the lock of a project
- **WHEN** an analysis of the anchor moves to another project before the lock is free
- **THEN** the prune keeps that anchor with its analysis, and it deletes the other dead anchors

### Requirement: Only an absent folder is gone

A prune MUST read a folder as gone only when the system answers that nothing is at its recorded path. Each other failure MUST keep the records of that anchor, for example no permission, a stale mount, or no answer before the limit of time. The answer MUST name that anchor and its place in `kept`, and the command MUST print them. Such an anchor MUST NOT stop the prune of another anchor.

The search for a moved folder MUST read each place again for each prune. An anchor MUST stay when the search finds its marker, also when more than one folder holds it, or when a read of the database fails.

#### Scenario: A folder that gives an error

- **GIVEN** an anchor whose folder is in a folder that the server cannot open, and another anchor whose folder is gone
- **WHEN** a person runs a prune
- **THEN** the prune keeps the first anchor and names its place, and it lists the other one

#### Scenario: A folder that does not answer

- **GIVEN** an anchor whose recorded folder does not answer, and another anchor whose folder is gone
- **WHEN** a person runs a prune
- **THEN** the prune keeps the first anchor and names its place, and it deletes the other one

#### Scenario: A search with no clear answer

- **GIVEN** an anchor whose folder is not at its recorded path, and two folders that hold its marker
- **WHEN** a person runs a prune
- **THEN** the prune does not list or delete the anchor

#### Scenario: A folder that comes back after the list

- **GIVEN** a dry run that lists an anchor
- **WHEN** its folder comes back at a place of the search, and the person confirms the prune
- **THEN** the prune keeps the anchor and points it at that folder

### Requirement: A dead anchor has a warning when its folder can still be there

A dead anchor MUST have a warning for each place that leaves a doubt:

- a place of the search that the server cannot read, that holds a damaged marker, or that does not answer
- the nearest folder above the recorded path that is there, when it is empty, when it is a folder of drives (`/Volumes`, `/mnt`, `/media`, `/run/media`, or a folder of a person in the last two), when the server cannot read it, or when it does not answer. A link to nothing on the way up is such a place too. A drive that is not connected gives the same answer as a deleted folder

The command MUST print a short warning below the line of the anchor, with the first place and the count of the others. When a place is in the warnings of each line of a list of two or more, the command MUST show it one time above the list and not below the lines, with what the person can do. The question MUST say how many lines have a warning. The person decides, and a person never has to delete an empty folder to prune.

The command MUST send the warnings that the person saw as `accepted`, with their anchors. The server MUST keep each anchor that has another warning and name it in `kept`, because a warning can be new since the list. With no terminal, or with the list in a pipe or a file, no person saw the warnings. Thus the command MUST send none, and it MUST print each anchor that the prune kept.

#### Scenario: A search with an unclear place

- **GIVEN** an anchor whose folder moved to a place that the server cannot read, that holds a damaged marker, or that does not answer
- **WHEN** a person runs a prune
- **THEN** the line of the anchor has a warning that names the place, and the prune deletes the anchor only when the person accepts the warning

#### Scenario: A drive that is not connected

- **GIVEN** an anchor whose folder was on a drive, and the mount point is now an empty folder
- **WHEN** a person runs a prune
- **THEN** the line of the anchor has a warning that names the mount point

#### Scenario: A link to a drive that is not connected

- **GIVEN** an anchor whose recorded folder is a link to nothing, or is below one
- **WHEN** a person runs a prune
- **THEN** the line of the anchor has a warning that names the link

#### Scenario: One place for all lines

- **GIVEN** two dead anchors, and one place that is in the warnings of each
- **WHEN** a person runs a prune
- **THEN** the command shows the place one time above the list, and says to connect the drive, or to repair the access or the marker, and to run the prune again

#### Scenario: A warning that is new since the list

- **GIVEN** a person who accepted the warnings of an anchor
- **WHEN** another place of the search gives no clear answer before the prune
- **THEN** the prune keeps the anchor and names each place

#### Scenario: The question counts the warnings

- **GIVEN** two dead anchors, and one has a warning
- **WHEN** the command asks for the confirmation
- **THEN** the question says that 1 of 2 has a warning

#### Scenario: A prune with no terminal

- **GIVEN** a dead anchor with a warning, and one with none
- **WHEN** a script gives a yes to `inflexa prune` through a pipe
- **THEN** the prune deletes only the anchor with no warning, and the command names the one that it kept

### Requirement: A prune deletes only what it read under the locks

A prune MUST delete only the analyses that it read under the locks of their projects. The purge of an anchor MUST stop when the anchor gets a new folder. An anchor with a new folder, or with another analysis, MUST stay at the end, and `pruned` MUST NOT name it. The delete of each analysis MUST be one transaction with its erase. The delete of the anchors comes last. A stop between two deletes leaves the other analyses and their anchor, and the next prune goes on. The message of a prune that stops at a delete SHALL have the analysis, the reason, and the count of the deleted analyses.

#### Scenario: A new analysis during the purge

- **GIVEN** a prune that purges the analysis of an anchor
- **WHEN** a person makes another analysis at that anchor before the purge ends
- **THEN** the new analysis and the anchor stay, and `pruned` does not name the anchor

#### Scenario: A repair during the purge

- **GIVEN** a prune that purges the first of two analyses of an anchor
- **WHEN** a repair gives the anchor a new folder
- **THEN** the second analysis and the anchor stay, and `pruned` does not name the anchor

# Design

## Context

See proposal.md for the problem. The threat model of the user (2026-12-21): the agent acts for the person and sends what the walk lists to a model provider. A link out of the chosen folder sends files that the person did not choose. A folder swap during the walk needs a hostile local process, and is out of scope. Thus the walk needs no read of a folder by a verified handle.

`walkFiles` (`src/modules/staging/staging.ts`) has one caller, `list_launch_dir`. The pass of a source has its own walk, by descriptor.

Measured on macOS before the change: an anchor with `ext -> ../outside` lists `ext/secret.csv`. A folder of 50 000 dangling links grows the RSS by 171 MB, because the walk makes one promise and one `stat` for each entry at one time. The names of a folder are cheap: `readdir` of 200 000 names grows the RSS by 7 to 10 MB.

## Goals / Non-Goals

**Goals:**
- The listing holds only files inside the verified launch folder.
- The `lstat` calls in flight, the queued work, and the result have a fixed bound.
- No staged copy without the consent of the person.
- One open read of the synthesis record for each run.

**Non-Goals:**
- A walk that resists a swap of a folder during the walk (out of scope by the threat model).
- A bound on the names of one folder: Bun 1.4.2, the pinned Bun, reads the whole folder at the first `Dir.read()`.
- The Flamme change that sends `copy`.

## Decisions

### The walk: one folder at a time, `lstat` for each entry

The walk is depth first, in the `readdir` order. It reads one folder with `opendir`, and gives each name to a pool of 16 workers that call `lstat` (bigint). The producer waits for a free worker before it takes the next name, thus no call waits in a queue outside the pool. The results of a folder stay in name order. Then the walk enters each subfolder of that folder, one at a time.

- A link or a junction is an entry whose `lstat` is not a file and not a folder: the walk leaves it out. Thus no path through a link reaches the result.
- The `lstat` gives the size of each file. The tool drops its second `stat` pass and its queue, which read paths again after the walk.
- A set of `(dev, ino)` keys of the folders that the walk entered stops a bind mount that repeats a folder.
- The walk visits at most 10 000 entries, and gives `truncated` when it stops there. The result goes into the context of a model: 10 000 rows are already more than a model reads with use.
- The noise names use `isIgnoredWalkDir`, which folds the case on win32. `WalkFilter` and `STAGING_WALK_FILTER` go, because the walk has one caller.

Alternative: keep the parallel listing of folders and the ranks that order the aliases. The ranks exist for the aliases that a followed link makes. With no link to follow, only a bind mount makes an alias, and a walk of one folder at a time is deterministic with no rank. A listing of folders in parallel is faster on a network mount. No measurement shows a need for it, thus the walk stays simple.

### The verified folder

The tool reads the anchor row and probes its cached path only: `realpath` of the cached path, an `lstat` of `.inflexa` and of `.inflexa/id` that must show a plain folder and a plain file, and the marker read, whose id must be the id of the anchor. It calls no `resolveAnchor`, thus it writes no heartbeat and no healed cached path, also not for a marker that a link gives. A moved folder gives `no_anchor` until a resolve heals its cached path, for example the workspace lookup of a file tool of the agent. `readMarker` stays as it is, because a change there changes each resolve, and `writeMarker` then writes through the link.

No check runs after the walk: it defends against a swap only.

### One key function

`fileIdentityOf` (`staging.ts`) makes the bigint `(dev, ino)` key. `rules.ts` and `pass.ts` use it.

### The consent to a copy

- `source_items.copy_allowed` (0 or 1, default 0) keeps the consent. `copy` is the list of the paths of the warning that the person saw: the probe gives them as `copyPaths`. The add computes the warning again, and answers 409 when `copy` does not name each path of that warning, thus a pass between the probe and the add cannot give consent to a path that the person did not see. The add gives the consent only to the paths that its warning names: `copyWarningOf` gives the text and those paths. The upsert keeps the greater value for an item of the same kind, and stores the value of the add when the kind changes: a consent to a copy of a file is no consent to a copy of a tree.
- `source_item_states.uncopied_files` counts the files of the last pass that needed a copy and had no consent.
- The pass has the consent of each item in the walk item. Where it would copy (a link error of the copy set, or a read-only file on win32), an item with no consent gives the result `uncopied`: the pass keeps the entry and the record with no hash, as for an unreadable entry, and counts the reason `uncopied`, a skip reason.
- The source view gives the copy warning of uncopied files before the warning of copied files, because it asks for an act.
- The probe and the add of a project warn for each path that is an item with uncopied files. Thus "add again" gets a warning, the person continues, and the client sends the `copyPaths` of the probe. "Manage Local files" probes the added paths and the kept items whose last pass counted uncopied files, from `uncopiedFiles` of the item view, because a probe of each kept item can fail on a kept path that is gone, and can pass the limit of 1000 paths. Without this, a clean device probe gives no warning, and the person cannot consent from the TUI or from Flamme.
- The 409 uses the code `conflict`, with `{ copyWarning, copyPaths }` in `details`. A new code breaks the error schema of Flamme.
- The agent tool gives the consent when its approval request showed the warning. Its execute adds nothing when a path or the kind of a path is not what the request showed: a consent to a copy of a file is no consent to a copy of a folder. The TUI and `inflexa source add` send the `copyPaths` of the probe after the person continued after a warning. `source add` gets no new flag, because its confirm is the consent.

Alternative: accept the add and store no consent when `copy` is absent. Then a client that skips the probe adds items whose files never stage, with no question at the add. The 409 tells that client at once.

### The synthesis read

The route keeps a map from `analysisId` and `runId` to the read in flight, and deletes the entry when the read ends. A retry waits for the same read. An abort does not help: a read that a hung mount holds keeps its pool thread whatever the request does.

## Risks / Trade-offs

- [A swap during the walk can list a file outside the folder] → out of scope by the threat model; a hostile local process can read the files itself.
- [Bun 1.4.2 holds the names of one folder in memory] → about 70 bytes for each name. A Bun whose `opendir` streams makes it a bound of the walk with no change, because the walk stops reading at the limit.
- [A walk of one folder at a time is slower on a tree of many small folders on a network mount] → measure when a person reports it.
- [Existing items lose a copy of a changed file] → the old staged copy and its record stay, the view asks for an add again, and the add asks the person.
- [Flamme gets the 409 after "Continue" until it sends `copy` with the paths that it showed] → the Flamme change ships in the same release.

## Migration Plan

One agent.db migration adds the two columns with default 0. Rollback of the build keeps the columns, which an older build does not read.

# Tasks

## 1. The confined walk of list_launch_dir (#1121)

- [x] 1.1 Write the failing tests first: a link and a junction (win32) to an outside folder and a link to an outside file add no file; a failed marker check gives `no_anchor`; a linked `.inflexa` gives `no_anchor`; the anchor `last_seen` is unchanged after a listing; a wide folder keeps at most 16 `lstat` calls in flight and stops at the limit with `truncated: true`; a noise name in another case is skipped on win32. Record the red output in the lane report.
- [x] 1.2 Rewrite `walkFiles` in `staging.ts`: `opendir` of one folder at a time, a pool of 16 `lstat` workers with no queue, sizes in the result, a seen set of folder keys, the entry limit with `truncated`, and `isIgnoredWalkDir`. Delete `WalkFilter`, `STAGING_WALK_FILTER`, the ranks, and `folderIdentityOf`; add `fileIdentityOf`. Verify with `bun test src/modules/staging/test/staging.test.ts`.
- [x] 1.3 Use `fileIdentityOf` at each site that formats the key: `rules.ts` (`identityOf` and `checkSourcePath`) and `pass.ts` (`isProtected`). Verify with the staging tests.
- [x] 1.4 Change `launch_dir_tool.ts`: the verified `path` with `touch: false`, `realpath`, the marker link check, the sizes of the walk, and `truncated` in the result. Verify with `bun test src/modules/harness/test/launch_dir_tool.test.ts`.

## 2. The consent columns

- [x] 2.1 Migration 15 adds `source_items.copy_allowed` and `source_item_states.uncopied_files`; `addItems` takes the consent and keeps the greater value; `WalkItem` carries the consent; the item state upsert and read carry `uncopiedFiles`; a query gives the paths of the live items of a project, among given paths, whose state counts uncopied files. Verify with the db tests that the task names.

## 3. A copy only with the consent

- [x] 3.1 Write the failing tests first: an add route and the create route with a warning and no `copy` answer 409 `conflict` with `details.copyWarning` and add nothing; a pass with a link error of the copy set copies no file of an item with no consent, counts `uncopied`, keeps the old record, and the view gives the warning; the probe warns for an item with uncopied files; an add again with the `copyPaths` of the probe as `copy` lets the next pass copy. Record the red output.
- [x] 3.2 The pass: the result `uncopied` for an item with no consent, the reason `uncopied` in `PASS_REASONS` and in `SKIP_REASONS`, the item count, and the view warning. Verify with `bun test src/modules/staging`.
- [x] 3.3 The routes: `copy` in the bodies of the add and the create, the 409, the consent to `addItems`, and the probe of a project with the uncopied items. Verify with the route tests of sources and analyses.
- [x] 3.4 The clients: the TUI, `inflexa source add`, and `manage_sources` send the consent after the warning. Verify with their tests.
- [x] 3.5 `copy` is the list of the paths of the shown warning: the probes give `copyPaths`, the add and the create answer 409 when `copy` misses a path of the warning, and the clients send `copyPaths`. "Manage Local files" probes only the added paths and the kept items with `uncopiedFiles`. `manage_sources` compares the kind of each approved path at the add. Verify with the route, client, TUI, and tool tests.
- [x] 3.6 The marker read takes at most 4096 bytes, and a longer marker is `marker_corrupt`. Verify with `bun test src/modules/anchor`.

## 4. One synthesis read for each run

- [x] 4.1 Write the failing test first: two requests of the synthesis of one run while its read does not end start one read, and each gets its result. Record the red output.
- [x] 4.2 Coalesce the read in `runs.ts`. Verify with `bun test src/server/routes/test/runs.test.ts`.

## 5. Integration

- [x] 5.1 Run `bun run typecheck`, `bun run lint`, and the tests of the changed folders, and make sure that each passes.

## Workflow follow-up

- Sync the delta specs and archive the change as the last commit.

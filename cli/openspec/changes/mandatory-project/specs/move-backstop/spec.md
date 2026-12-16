## MODIFIED Requirements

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

## MODIFIED Requirements

### Requirement: The routes and the commands of the Local files

The server MUST give `GET /api/v1/projects/:projectId/sources` (the sources of the project, each with its item count and no items), `GET /api/v1/projects/:projectId/sources/:sourceId/items` (the items in the order of their entries, a list with `page` and `perPage` and the envelope of each list of `local-server`), `POST /api/v1/projects/:projectId/sources` with `{ paths }` (adds items to the Local files source, and makes the source at the first add), `DELETE /api/v1/projects/:projectId/sources/:sourceId/items/:itemId` (removes an item), `POST /api/v1/projects/:projectId/sources/:sourceId/refresh` (runs a pass, and gives the view of the source with the whole report of that pass), and `POST /api/v1/projects/:projectId/sources/link-probe`. A source view MUST carry the id, the kind, the name, `state` (`staging` with `{ done, total }`, or `ready`), the staged count, `stagedBytes`, `sizeAlert`, `copyWarning`, the state of the profile of the source, and its item count. The commands show the state of the profile; the TUI does not. An item view MUST carry the id, the entry, the path, the kind, and the state of the item from the last pass (`ready`, `unreachable` with its reason, or `refused` with its rule), or the result of the string rules before the first pass. A view of the list MUST carry `lastPassCounts`, the counts of the report only, thus its size does not grow with the paths of a report. The answer of a refresh MUST carry `lastPass`, the whole report, with at most 100 paths of each reason. `total` MUST be the file count of the last pass, or `null` before the first pass. Each client MUST show each path of a view and of a report with each control character, line or paragraph separator, and bidi format character written as `\u{hex}`, and each other character as it is, with no quotes: the TUI and the commands through one function in `src/lib/` beside the name rule, and Flamme with the same rule. The commands `inflexa source ls|add|rm|refresh [--project <p>]` MUST be clients of these routes: `source ls` lists the items with the entry, the path, the kind, and the state of each; `source add <paths>` adds items; `source rm <path|entry>` removes an item; `source refresh` runs a pass of the source. Without `--project`, a command MUST use the project of the nearest folder at or above its working folder that has a marker, and MUST refuse with a message that asks for `--project` when that folder has no project or no such folder exists. `source rm` MUST match an item by its entry, by its stored path, or by the real path of its argument. When a win32 path of the argument does not resolve, `source rm` MUST compare the fold of the argument with the fold of each stored path, with the fold function of `entry_key`, and MUST NOT use `COLLATE NOCASE`. When the fold matches two or more items, it MUST refuse, name each path, and remove nothing. The routes under `{A}/inputs` and the commands `inflexa inputs` and `inflexa profile` MUST be absent.

#### Scenario: Add an item to the project of the folder

- **GIVEN** the folder `/data/trial` with its project `trial`
- **WHEN** `inflexa source add counts.csv` runs in `/data/trial`
- **THEN** the Local files source of `trial` has the item `/data/trial/counts.csv` with the entry `trial/counts.csv`

#### Scenario: A folder with no project

- **GIVEN** the folder `/data/new` with no project
- **WHEN** `inflexa source add counts.csv` runs in `/data/new`
- **THEN** the command asks for `--project`, exits non-zero, and makes no project

#### Scenario: A command in a subfolder of a project folder

- **GIVEN** the folder `/data/trial` with its project `trial`, and the subfolder `/data/trial/raw` with no marker
- **WHEN** `inflexa source add counts.csv` runs in `/data/trial/raw`
- **THEN** the Local files source of `trial` has the item `/data/trial/raw/counts.csv`

#### Scenario: Remove an item on a gone disk

- **GIVEN** an item on an external disk that is not connected
- **WHEN** `inflexa source rm /Volumes/lab/counts` runs
- **THEN** the item leaves the source

#### Scenario: Remove an item by its entry

- **GIVEN** the item `/b/y/counts.csv` with the entry `y/counts.csv`
- **WHEN** `inflexa source rm y/counts.csv` runs
- **THEN** the item leaves the source

#### Scenario: A typed path on win32 matches with the Unicode fold

- **GIVEN** the item `i1` at `D:\Données\x.csv`, and an absent disk `D:`
- **WHEN** `inflexa source rm D:\DONNÉES\x.csv` runs
- **THEN** `i1` leaves the source, which a compare with `COLLATE NOCASE` does not find

#### Scenario: Two fold matches are an ambiguity

- **GIVEN** the items `i1` at `D:\straße\x.csv` and `i2` at `D:\strasse\x.csv`, and an absent disk `D:`
- **WHEN** `inflexa source rm D:\STRASSE\x.csv` runs, and then `inflexa source rm D:\strasse\x.csv`
- **THEN** the first names the paths of `i1` and `i2` and removes nothing, and the second removes `i2` by the exact match

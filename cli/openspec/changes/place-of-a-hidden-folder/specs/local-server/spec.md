## MODIFIED Requirements

### Requirement: The server gives the home folder and the entries of a folder

`GET /api/v1/fs/home` MUST give `{path}`, the canonical path of the home folder of the OS user that runs the server. When the server cannot resolve the home folder, it MUST give the home path as the operating system gives it.

`GET /api/v1/fs/list?path=<absolute path>` MUST give the entries of one folder in the list shape, with the key `entries`. The response MUST also give `folder: {path, readable}`. `folder.path` is the canonical path of the folder, with each symbolic link resolved. `folder.readable` is the verdict of the mode bits and the owner ids for the server user.

Each entry MUST give these fields:

- `name`, and `path`: the canonical folder path joined with the name
- `type`: `file`, `folder`, or `symlink`, from the folder read. Each other type of entry is `file`.
- `kind`: the kind of the file from the kind map of the file system routes. It is `null` for a folder, for a link whose `targetKind` is `folder`, and for a name that the map does not know.
- `language`: the highlighter language of the file from the map of the file system routes. It is `null` for a folder and for a link whose `targetKind` is `folder`. It is `text` for a name that the map does not know.
- `link`: `null` for an entry that is not a link. For a link, it is `{target, broken, targetKind}`:
  - `target`: the text that the link stores, or `null` when the server cannot read it
  - `broken`: true when the read of the target fails with `ENOENT` or `ENOTDIR` (the target does not exist), or with `ELOOP` (the chain of links loops). Each other failure, for example `EACCES`, gives `false`.
  - `targetKind`: `file` or `folder`, or `null` when the server cannot read the target
- `size`: the size in bytes of a file, or `null` for a folder
- `modifiedAt`: the time of the last change, as an ISO 8601 string
- `mode`: the permission bits
- `readable` and `writable`: the verdict of the mode bits and the owner ids for the server user
- `hidden`: true when the name starts with `.`
- `itemCount`: for a folder and for a link whose `targetKind` is `folder`, the count of the names in that folder. The count obeys the `hidden` value of the request. Thus it is equal to the `total` of a list of that folder with the same value. It is `null` for each other entry, and for a folder that the server cannot read.
- `isSource`: true when the entry is an item of the Local files source of the project of the analysis of `analysisId`, or is inside a folder item. The server compares the path of the entry with the stored path of each item, with the separator of its form. A file item marks only its own path. A folder item marks its own path and each path inside it, with a boundary-safe test: `/a/bc` is not inside `/a/b`. A path inside a folder item with a segment below the item that starts with a dot is not in the source, and it is not marked, because the pass of the source leaves it out. The metadata files of a Zarr store of version 2, which the pass keeps, are marked, and a folder or a link with such a name is not. Thus the workspace of an analysis whose folder is also a folder item is not marked.
- `origin`: `{runId, stepId}` of the step that wrote the file, from the artifact ledger of the analysis of `analysisId`. It is `null` when the ledger has no row for the path, or when its row has no run or no step. It is also `null` for a path outside the workspace folder of the analysis.
- `dataset`: `{kind, files, sizeBytes, otherFiles}` of a folder that the harness knows as one dataset, from its items: the items of the source that holds the folder, or those of the analysis of `analysisId` for a folder of its workspace. `kind` is `zarr`, `10x`, or `dicom`. `files` is the count of the files of the dataset, and `otherFiles` is true when the folder holds a file that is not one of them. It is `null` for each other entry, and without `analysisId`.

Without `analysisId`, each `isSource` MUST be false, and each `origin` and each `dataset` MUST be `null`. Thus one route serves the picker of an analysis and the folder browser of a new analysis.

For a link, `size`, `modifiedAt`, `mode`, `readable`, and `writable` MUST describe the target. A fact that the server cannot read MUST be `null`, and the entry MUST stay in the list. `folder.readable` MUST be `null` when the server cannot read the facts of the folder. On a platform with no POSIX user ids, `mode`, `readable`, `writable`, and `folder.readable` MUST be `null`.

The sort MUST use the type from the folder read: each `folder` first, then each other entry. Each group MUST be in case-insensitive name order, with a fixed order for two names that differ only in case. Thus a link to a folder sorts with the files.

The list MUST hide each hidden entry. The query value `hidden=true` MUST show them. `total` MUST count the entries after this filter.

The query value `namePrefix` MUST select the entries whose name starts with the prefix, with no regard to case. A hidden entry MUST come back only when the prefix starts with a dot. With a non-empty prefix, `hidden` does not change which entries come back. An absent or empty `namePrefix` is no prefix, and the hidden rule of the request applies. `total` MUST count the entries after the prefix filter.

The list MUST take the paging values of the other lists. The server MUST read the facts, the item count, the input mark, and the origin only for the entries of the page. It MUST read the facts and the item counts in a queue of fixed width.

The server MUST read the sources of the project and locate the workspace folder at most one time for each request. It MUST send at most one read of the artifact ledger for each page. It MUST send no ledger read when no entry of the page is inside the workspace folder.

The server MUST read the artifact ledger only when the runtime boot is ready. Before that, each `origin` and each `dataset` MUST be `null`, and the list MUST still answer. A failed ledger read MUST give `null` for each `origin`, and the list MUST still answer. A failed read of the sources or of the workspace folder of the analysis in the database of the server MUST give 500 `internal_error`.

The server MUST run each read of the list off the event loop. A folder on a hung mount MUST stop only its own request.

#### Scenario: The home folder

- **WHEN** a client sends `GET /api/v1/fs/home`
- **THEN** the server answers 200 with the canonical path of the home folder of the server user in `path`

#### Scenario: A home folder behind a link

- **GIVEN** a server user whose home path holds a symbolic link
- **WHEN** a client sends `GET /api/v1/fs/home`
- **THEN** `path` is the real path of the home folder, with each link resolved

#### Scenario: A folder lists folders first

- **GIVEN** a folder that holds the folder `beta`, the files `alpha.txt` and `Zeta.txt`, and the file `.env`
- **WHEN** a client lists the folder
- **THEN** the entries are `beta`, `alpha.txt`, and `Zeta.txt`, in this order, and `total` is 3
- **AND** `beta` has the type `folder`, the kind `null`, and a `null` size
- **AND** `alpha.txt` has the kind `doc`, its size, its time, its mode, and `readable` true

#### Scenario: The hidden entries show on request

- **GIVEN** the same folder
- **WHEN** a client lists it with `hidden=true`
- **THEN** the entries include `.env` with `hidden` true, and `total` is 4

#### Scenario: A link gives its target

- **GIVEN** a folder that holds a link `data` to a folder, and a link `gone` to a path that does not exist
- **WHEN** a client lists the folder
- **THEN** `data` has the type `symlink`, its stored target, `broken` false, `targetKind` `folder`, and the kind `null`
- **AND** `gone` has `broken` true, `targetKind` `null`, and `null` facts
- **AND** both links sort after each `folder` entry

#### Scenario: A page of a large folder

- **GIVEN** a folder that holds 250 files
- **WHEN** a client lists it with `page=1` and `perPage=100`
- **THEN** the entries are the 101st to the 200th entry of the sort, `total` is 250, and `hasMore` is true

#### Scenario: The canonical path of a folder

- **GIVEN** a link `l` to a folder `f`
- **WHEN** a client lists the path of `l`
- **THEN** `folder.path` is the canonical path of `f`, and the path of each entry starts with it

#### Scenario: The item count of a folder

- **GIVEN** a folder that holds the folder `sub` with the files `a.csv` and `.hidden`, and the file `b.csv`
- **WHEN** a client lists the folder
- **THEN** `sub` has `itemCount` 1, and `b.csv` has `itemCount` `null`
- **AND** with `hidden=true`, `sub` has `itemCount` 2

#### Scenario: A folder that the server cannot read

- **GIVEN** a folder that holds the folder `locked` with mode 000, and a server that does not run as root
- **WHEN** a client lists the folder
- **THEN** `locked` stays in the list with `itemCount` `null`

#### Scenario: A name prefix

- **GIVEN** a folder that holds `Counts.csv`, `counts-raw.csv`, `meta.json`, and `.counts`
- **WHEN** a client lists it with `namePrefix=cou`
- **THEN** the entries are `counts-raw.csv` and `Counts.csv`, in the order of the sort, and `total` is 2

#### Scenario: A name prefix with a dot

- **GIVEN** the same folder
- **WHEN** a client lists it with `namePrefix=.c` and no `hidden`
- **THEN** the one entry is `.counts`

#### Scenario: No analysis

- **GIVEN** a folder that is an item of the source of the project of analysis `a1`, with a file that a step of `a1` wrote
- **WHEN** a client lists the folder with no `analysisId`
- **THEN** each entry has `isSource` false and `origin` `null`

#### Scenario: A declared input folder

- **GIVEN** analysis `a1` whose project has the folder item `/data/study`
- **WHEN** a client lists `/data` with `analysisId=a1`
- **THEN** the entry `study` has `isSource` true, and the entry `study-old` has `isSource` false
- **AND** a list of `/data/study` with `analysisId=a1` gives `isSource` true for each entry

#### Scenario: A workspace inside a folder item

- **GIVEN** analysis `a1` with the workspace `/data/study/.inflexa/analyses/study`, whose project has the folder item `/data/study`
- **WHEN** a client lists the workspace with `analysisId=a1`
- **THEN** each entry has `isSource` false
- **AND** a list of `/data/study` with `analysisId=a1` gives `isSource` true for `counts.csv`

#### Scenario: The step that wrote a file

- **GIVEN** analysis `a1` whose workspace folder is `<W>`, and the ledger row `runs/r1/s1/output/de.csv` of run `r1` and step `s1`
- **WHEN** a client lists `<W>/runs/r1/s1/output` with `analysisId=a1`, after the runtime boot is ready
- **THEN** the entry `de.csv` has `origin` `{runId: "r1", stepId: "s1"}`
- **AND** an entry with no ledger row has `origin` `null`

#### Scenario: One ledger read for each page

- **GIVEN** analysis `a1`, and a folder of its workspace that holds 150 files
- **WHEN** a client lists the folder with `analysisId=a1` and `perPage=100`
- **THEN** the server sends one ledger read with the 100 relative paths of the page

#### Scenario: A folder outside the workspace

- **GIVEN** analysis `a1`, and a folder outside its workspace folder
- **WHEN** a client lists the folder with `analysisId=a1`
- **THEN** the server sends no ledger read, and each `origin` is `null`

#### Scenario: The origin before the runtime boot is ready

- **GIVEN** analysis `a1`, and a server whose runtime boot is not ready
- **WHEN** a client lists a folder of the workspace of `a1` with `analysisId=a1`
- **THEN** the server answers 200, and each `origin` is `null`

#### Scenario: A folder that is a dataset

- **GIVEN** an analysis whose project has the source folder `data/` with the Zarr store `cells.zarr` of 501 files, and a pass and a refresh of the facts that ended
- **WHEN** a client lists `data/` with the `analysisId`
- **THEN** the entry `cells.zarr` has `type` `folder` and `dataset` with the kind `zarr`, 501 files, and `otherFiles` false
- **AND** each other entry has `dataset` `null`

### Requirement: A preview, a read, and a list of an analysis keep the links of an agent inside the project

An agent can write into the workspace of its analysis and into the download folder of the project. `GET /api/v1/fs/preview`, `GET /api/v1/fs/read`, and `GET /api/v1/fs/list` with an `analysisId` MUST follow the path link by link. A link that one of these folders holds MUST end in the workspace, in the download folder, or in the Local files of the project. A place that `isSource` does not mark is not in the Local files. Otherwise the server MUST answer 403 `forbidden` with `details.code` `outside_project`, and the response holds no byte and no entry of the target. The message MUST give the reason, and it MUST say that the person can open the folder of the target directly.

The folder that holds the link decides, not the start of the path. Thus a link of the person into the workspace does not open a link of the workspace that leads outside. The download folder counts as a folder of the agent, also when it is inside a folder of the Local files.

When the disk does not show one of these folders now, the rule MUST apply to each link, because the link can be in that folder.

A link in each other folder is the work of the person, and it MUST open as before. A path with no link MUST open as before. The server looks for the target before it applies the rule, thus a link to an absent path MUST answer 404 `not_found`, also when that path is outside the project. A request with no `analysisId` MUST NOT get this rule, thus the file picker can open each place on the machine. The list of the folder that holds a link MUST show the link and its facts as before. `itemCount` of a link to a folder is the count of the target, as `size` and the other facts are of the target.

The server MUST open the path that it checked. A link that comes into this path after the check MUST NOT give a byte of its target. For a list, the server MUST make sure before and after the read that the path is still the folder that it opened. Otherwise it MUST answer 403 `forbidden`.

#### Scenario: A link of the workspace that leads outside

- **GIVEN** a link in the workspace of analysis `a1` to a file outside the project
- **WHEN** a client asks for the preview or the bytes of the link with `analysisId=a1`
- **THEN** the server answers 403 `forbidden` with `details.code` `outside_project`

#### Scenario: A link of the download folder

- **GIVEN** a link in the download folder of the project to a file outside the project
- **WHEN** a client asks for the preview or the bytes of the link with the `analysisId`
- **THEN** the server answers 403 `forbidden` with `details.code` `outside_project`

#### Scenario: A link inside the project

- **GIVEN** a link in the workspace to a file of the Local files of the project
- **WHEN** a client asks for the preview or the bytes of the link with the `analysisId`
- **THEN** the server gives the file

#### Scenario: A link of the person

- **GIVEN** a link to a file outside the project, in a folder of the Local files that is not the download folder
- **WHEN** a client asks for the preview or the bytes of the link with the `analysisId`
- **THEN** the server gives the file

#### Scenario: A link that comes after the check

- **GIVEN** a file of the workspace that becomes a link to outside after the server checked the path
- **WHEN** the server opens the path
- **THEN** the open fails, and the response holds no byte of the target

#### Scenario: The folder of the analysis is not on the disk

- **GIVEN** an analysis whose folder the disk does not show now
- **WHEN** a client asks for the bytes of a link that leads outside the project, with the `analysisId`
- **THEN** the server answers 403 `forbidden` with `details.code` `outside_project`

#### Scenario: A link with no analysis

- **WHEN** a client asks for the preview or the bytes of a link with no `analysisId`
- **THEN** the server gives the target of the link

#### Scenario: A list through a link of an agent

- **GIVEN** a link in the workspace, or in the download folder, to a folder outside the project
- **WHEN** a client lists the link, or a folder below it, with the `analysisId`
- **THEN** the server answers 403 `forbidden` with `details.code` `outside_project`, and the message says that the person can open the folder of the target directly

#### Scenario: A list through a link of the person

- **GIVEN** a link to a folder on a different disk, in a folder of the Local files that is not the download folder
- **WHEN** a client lists the link, or a folder below it, with the `analysisId`
- **THEN** the server gives the entries of the folder

#### Scenario: A link that comes during a list

- **GIVEN** a folder of the workspace that becomes a link to outside after the server checked the path
- **WHEN** the server ends the list in the folder
- **THEN** the server answers 403 `forbidden`, and the response holds no entry of the target

#### Scenario: A link of the workspace to a hidden folder of a source

- **GIVEN** a link in the workspace to a file in the folder `.inflexa` of a folder item, outside the workspace
- **WHEN** a client reads the link with `analysisId`
- **THEN** the server answers 403 `forbidden` with `details.code` `outside_project`

### Requirement: The server searches the names under a folder

`GET /api/v1/fs/search?path=<absolute path>&q=<text>` MUST give the entries under the folder whose name matches `q`. The body is `{hits, truncated}`. Each hit is `{entry, subpath}`:

- `entry`: the entry in the shape of a list entry of `GET /api/v1/fs/list`, with each field of that shape and the same enrichment: `kind`, `itemCount`, `isSource`, and `origin`.
- `subpath`: the path of the folder that holds the entry, relative to the canonical scope, with `/` as the separator. It is the empty string for a direct child of the scope.

The match MUST use the subsequence contract of the fuzzy scorer against the name of the entry. A folder and a file are both entries. An empty or absent `q` MUST match each entry. The hits MUST be in the order of the score, best first. Two hits with one score MUST be in the order of their depth, the shallower first, and then in code-unit order of their name.

The query value `limit` MUST bound the count of the hits, with the default 50 and the maximum 200. A value that is not a positive integer gives the default. The server MUST keep only the best `limit` hits during the score. It MUST NOT sort each match.

The query value `hidden` MUST take the values of `fs/list`. Without `hidden=true`, the walk MUST skip each hidden entry and MUST NOT enter a hidden folder. With `hidden=true`, the walk MUST index each hidden entry and enter each hidden folder.

A Zarr store below the scope MUST be one entry, as in the list: its name can match, and the walk MUST NOT index an entry inside it, also with `hidden=true`. A folder is a Zarr store when it holds a file, and not a folder or a link, with the name `zarr.json`, `.zgroup`, or `.zarray`. When the scope itself is a store, or a group of one, the walk MUST index each entry below it.

The server MUST read the facts, the item count, the source mark, and the origin only for the hits of the response. It MUST send at most one read of the artifact ledger for each response, with the rules of the list.

`truncated` MUST be true when the walk of the scope is not complete at the time of the score. It MUST also be true when a cap stopped the walk. It MUST be false when the walk ended with no cap. A folder that the walk skipped, because the server cannot read it, MUST NOT set `truncated`.

#### Scenario: A nested hit

- **GIVEN** the scope `/data` that holds `raw/counts.csv` and `figures/volcano.png`
- **WHEN** a client sends `GET /api/v1/fs/search?path=/data&q=volc`
- **THEN** the server answers 200 with one hit, whose `entry.name` is `volcano.png`, whose `entry.path` is `/data/figures/volcano.png`, and whose `subpath` is `figures`
- **AND** `entry.kind` is `figure`

#### Scenario: A folder is a hit

- **GIVEN** the scope `/data` that holds the folder `figures`
- **WHEN** a client searches `/data` for `fig`
- **THEN** one hit has `entry.name` `figures`, `entry.type` `folder`, and `subpath` the empty string

#### Scenario: A hidden entry stays out of the hits

- **GIVEN** the scope `/data` that holds `.cache/volcano.png` and `figures/volcano.png`
- **WHEN** a client searches `/data` for `volcano` with no `hidden`
- **THEN** the hits hold `figures/volcano.png` only
- **AND** a search with `hidden=true` gives the two entries

#### Scenario: The best hits only

- **GIVEN** a scope with 30 entries whose name matches `a`
- **WHEN** a client searches for `a` with `limit=10`
- **THEN** the response holds 10 hits, in the order of the score

#### Scenario: One ledger read for the hits

- **GIVEN** analysis `a1` whose workspace folder is the scope, and a runtime that is ready
- **WHEN** a client searches the scope with `analysisId=a1` and gets 5 hits
- **THEN** the server sends one read of the artifact ledger, for the paths of the 5 hits
- **AND** each hit inside the workspace folder carries the `origin` of its ledger row

#### Scenario: The facts come for the hits only

- **GIVEN** a scope with 1000 entries, of which 3 match the query
- **WHEN** a client searches the scope
- **THEN** the server reads the facts of the 3 hits, and of no other entry

#### Scenario: A Zarr store in the scope

- **GIVEN** the store `/data/cells.zarr` with the array `obs/n_counts`
- **WHEN** a client sends `GET /api/v1/fs/search?path=/data&q=counts`, and then the same with `q=cells`
- **THEN** the first response has no hit inside the store, and the second one has the hit `cells.zarr`

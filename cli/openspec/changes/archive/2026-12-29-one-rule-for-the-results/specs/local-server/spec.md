## MODIFIED Requirements

### Requirement: The server lists the artifact ledger of an analysis

`GET {A}/artifacts` MUST give one page of the artifact ledger of the analysis in the list shape, with the key `artifacts`. Each item MUST carry these fields:

- `path`, relative to the workspace folder of the analysis. The query value `path` takes the same form.
- `absolutePath`: the canonical path of the workspace folder joined with `path`. `GET /api/v1/fs/read?path=` takes this form. It is `null` when the server cannot locate the workspace folder. When the located folder does not exist on disk, the server joins the path of the folder as it located it.
- `dataset`: the same value as the `dataset` of an entry of the folder list, or `null` for a file.
- `size`, in bytes, or `null` for a synthesis whose size nobody recorded
- `fileType`, or `null`
- `kind` and `language`: the kind and the highlighter language of the file name of `path`, from the map of the file system routes. `kind` is `null` and `language` is `text` for a name that the map does not know.
- `role`, `step_output`, `step_summary`, or `synthesis`: the kind of file. The synthesis of a run has the owner `run` and no step.
- `ownerKind`, `run`, `thread`, or `analysis`: the owner of the file, as the artifact list of Nexus gives it. A file that a session wrote outside a run has the owner `thread` or `analysis`.
- `runId` and `stepId`, or `null`
- `threadId`: the thread of a `thread` owner, else `null`
- `createdAt`, the time of the first registration of the path
- `note`: what an agent wrote about that one file, whole: the title of the note when it has one, else its description, or `null` when no agent wrote about the file. The words about a group of files are not the note of one of its files.
- `template`: the template that rendered the file, or `null`. It holds the template reference, the label, the method, the snapshot digest when the template source has releases, and the environment match. Only a script that `run_template` wrote has one. A template can come from any template source.

The server MUST read the notes of one page together, and not one by one. When this read fails, the server MUST answer 500 `internal_error`.

The server MUST locate the workspace folder one time for each request, not one time for each item. The search MUST NOT make a folder, and it MUST NOT record an anchor sighting. It can repair the stored path of a moved anchor, as each workspace lookup does. A workspace folder that the server cannot locate MUST NOT fail the request. A failed read of the database MUST give 500 `internal_error`.

The query values `runId`, `stepId`, and `fileType` MUST each select the rows with that exact value. The query value `path` MUST select the row whose path is equal to the value, and case is significant. The query value `q` MUST select the rows whose path holds the text, with no regard to case. An absent or empty value MUST select each row. The filters MUST combine with AND, and `total` MUST count the rows that they select.

The extension of a path is the text after the last dot of its file name, in lower case. A file name has no extension in each of these cases:

- It has no dot.
- Its only dot is its first character.
- It ends with a dot.

The query value `extension` MUST be a list of extensions with a comma between them, for example `png,svg`. It MUST select the rows whose path has one of these extensions, with no regard to case. The server MUST remove the spaces at the start and the end of each member, and it MUST ignore an empty member. A value with no member MUST select each row.

The response MUST add `extensionCounts` to the list shape. It MUST give one entry `{ extension, count }` for each extension that a selected row has, in the order of the extension. It MUST give one last entry with `extension` `null` for the selected rows that have no extension. It MUST give no entry with a count of 0. The counts MUST sum to `total`, and they MUST NOT depend on the page.

The response MUST also add `results` to the list shape: the count of the selected rows that are a result, with no regard to the page. Each row MUST carry `isResult`. The harness decides it, and the server MUST have no rule of its own.

The query value `role` MUST select the rows with that role, `step_output`, `step_summary`, or `synthesis`. An absent or empty `role` MUST select each row. A different value MUST give 400 `validation_error` with the field error under `role`, and the server MUST then send no ledger read. The filter applies to `total` and to `extensionCounts`, as each filter does. A `step_output` row of a session carries no run. Thus with `role=step_output` and no `runId`, `total` is equal to the sum of the `artifactCount` of the runs of the analysis and the count of the `step_output` rows of the sessions.

The `sort` query value MUST select the order. `path` orders by the path, and it is the default. `recent` orders by `createdAt`, newest first, and the path breaks a tie. An absent or empty `sort` MUST select the default. A different value MUST give 400 `validation_error` with the field error under `sort`.

Each request MUST send one paged read of the harness ledger, with the limit and the offset of the page. The count of its statements MUST NOT depend on the page size. The route needs the harness runtime, thus it MUST answer 503 `unavailable` before the phase is `ready`. A failed ledger read MUST give 500 `internal_error`.

#### Scenario: The volcano figures of each run

- **GIVEN** analysis `a1` with a volcano figure in run `r1`, a volcano figure in run `r2`, and a volcano table of the type `output`
- **WHEN** a client sends `GET /api/v1/analyses/a1/artifacts?fileType=figure&q=volcano`
- **THEN** the server answers with the two figures, each with its `runId` and its `stepId`, and `total` is 2

#### Scenario: An absolute path for each item

- **GIVEN** analysis `a1` whose workspace folder has the canonical path `<W>`, and the ledger row `runs/r1/s1/figures/volcano.png`
- **WHEN** a client lists the artifacts of `a1`
- **THEN** the item has `path` `runs/r1/s1/figures/volcano.png` and `absolutePath` `<W>/runs/r1/s1/figures/volcano.png`
- **AND** `GET /api/v1/fs/read?path=<W>/runs/r1/s1/figures/volcano.png` gives the bytes of the figure

#### Scenario: A workspace folder that the server cannot locate

- **GIVEN** analysis `a1` whose anchor folder is gone, and a ledger with rows for `a1`
- **WHEN** a client lists the artifacts of `a1`
- **THEN** the server answers 200, and each item has `absolutePath` `null`

#### Scenario: The newest artifacts first

- **WHEN** a client sends `GET /api/v1/analyses/a1/artifacts?sort=recent`
- **THEN** the item with the newest `createdAt` comes first

#### Scenario: A bad sort value

- **WHEN** a client sends `GET /api/v1/analyses/a1/artifacts?sort=size`
- **THEN** the server answers 400 `validation_error` with a field error under `sort`

#### Scenario: The run outputs of an analysis

- **GIVEN** analysis `a1` with two run outputs and the synthesis of run `r1`, and one run output of run `r2`
- **WHEN** a client sends `GET /api/v1/analyses/a1/artifacts?role=step_output`
- **THEN** the server sends one ledger read with the role `step_output`
- **AND** it answers with the three run outputs, and `total` is 3

#### Scenario: A bad role value

- **WHEN** a client sends `GET /api/v1/analyses/a1/artifacts?role=output`
- **THEN** the server answers 400 `validation_error` with a field error under `role`
- **AND** the server sends no ledger read

#### Scenario: One read for each page

- **WHEN** a client sends `GET /api/v1/analyses/a1/artifacts?page=2&perPage=50`
- **THEN** the server sends one ledger read with the limit 50 and the offset 100

#### Scenario: A link finds the run of a file

- **GIVEN** analysis `a1` with `runs/r1/s1/output/de.csv` and `runs/r2/s1/output/de.csv.bak`
- **WHEN** a client sends `GET /api/v1/analyses/a1/artifacts?path=runs/r1/s1/output/de.csv`
- **THEN** the server answers with that one item, with `runId` `r1` and `stepId` `s1`, and `total` is 1

#### Scenario: The figures of a run by their extensions

- **GIVEN** run `r1` of analysis `a1` with `runs/r1/s1/figures/a.PNG`, `runs/r1/s1/figures/b.svg`, and `runs/r1/s1/output/c.csv`
- **WHEN** a client sends `GET /api/v1/analyses/a1/artifacts?runId=r1&extension=png,%20SVG,`
- **THEN** the server sends one ledger read with the extensions `png` and `svg`
- **AND** it answers with the two figures, and `total` is 2

#### Scenario: The count of each extension of a run

- **GIVEN** run `r1` of analysis `a1` with two PNG files, one CSV file, and the file `README`
- **WHEN** a client sends `GET /api/v1/analyses/a1/artifacts?runId=r1&perPage=1`
- **THEN** the server answers with one item, and `total` is 4
- **AND** `extensionCounts` is `[{ "extension": "csv", "count": 1 }, { "extension": "png", "count": 2 }, { "extension": null, "count": 1 }]`

#### Scenario: The kind and the language of each row

- **GIVEN** analysis `a1` with the rows `runs/r1/s1/scripts/de.R`, `runs/r1/s1/figures/a.webp`, and `runs/r1/s1/output/notes.xyz`
- **WHEN** a client lists the artifacts of `a1`
- **THEN** `de.R` has the kind `code` and the language `r`
- **AND** `a.webp` has the kind `figure` and the language `text`
- **AND** `notes.xyz` has the kind `null` and the language `text`

#### Scenario: A file of a report session names its session

- **GIVEN** a report session `r-1` that wrote the derived table `report-sessions/r-1/derived/by_group.csv`, and a run `r1` with one output
- **WHEN** a client sends `GET {A}/artifacts?role=step_output`
- **THEN** the item of the table has `ownerKind` `thread`, `threadId` `r-1`, and `runId` and `stepId` `null`
- **AND** the item of the run output has `ownerKind` `run`, `runId` `r1`, and `threadId` `null`

#### Scenario: A store of a step in the artifact list

- **GIVEN** a step that wrote the Zarr store `output/cells.zarr` with 21 files
- **WHEN** a client lists the artifacts of its run
- **THEN** one entry stands for the store, with `dataset` of the kind `zarr` and 21 files, and no entry stands for a chunk

#### Scenario: A file with a note, and a file with none

- **GIVEN** a run with the file `volcano.png`, whose note is `Volcano plot of the treated samples against the controls.`, and the file `run.log` with no note
- **WHEN** a client lists the artifacts of the run
- **THEN** `note` of `volcano.png` is that sentence, and `note` of `run.log` is `null`

#### Scenario: A note with a short title

- **GIVEN** a file whose note has the title `Volcano plot` and a description
- **WHEN** a client lists the artifacts
- **THEN** `note` of the file is `Volcano plot`

#### Scenario: A file of a group

- **GIVEN** 40 figures with one note for the group, and no note for each figure
- **WHEN** a client lists the artifacts
- **THEN** `note` of each figure is `null`

#### Scenario: The notes cannot be read

- **WHEN** the list of the artifacts is read and the read of the notes fails
- **THEN** the server answers 500 `internal_error`

#### Scenario: The results of an analysis

- **GIVEN** a run with `de.csv`, `volcano.html`, `de.py`, and `params.json`
- **WHEN** a client lists the artifacts of the analysis
- **THEN** `total` is 4 and `results` is 2, and `isResult` is true for `de.csv` and `volcano.html` only


### Requirement: A run summary gives the artifact count of the run

Each run of `GET {A}/runs` and the run of `GET {A}/run/:runId` MUST carry `artifactCount`, the count of the step outputs that the run registered. A run with no step output MUST give 0. This is the count of the run-completed card. Each run MUST also carry `resultCount`, the count of these outputs that are a result.

The runs of one page MUST get their counts from one grouped read of the harness, whatever the page size. A failed count read MUST NOT fail the response. Then `artifactCount` and `resultCount` MUST be absent on each run of the response, and the failure MUST go to the log.

#### Scenario: The counts of a page of runs

- **GIVEN** run `r1` with 3 step outputs and run `r2` with none
- **WHEN** a client lists the runs of the analysis
- **THEN** `r1` has `artifactCount` 3 and `r2` has `artifactCount` 0
- **AND** the server sends one count read for the page

#### Scenario: A failed count read

- **GIVEN** a count read that fails
- **WHEN** a client lists the runs of the analysis
- **THEN** the server answers 200, and no run has `artifactCount`

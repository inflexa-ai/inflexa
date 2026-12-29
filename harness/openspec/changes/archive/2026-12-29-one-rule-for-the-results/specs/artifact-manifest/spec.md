## ADDED Requirements

### Requirement: One rule tells the results of an analysis

The harness MUST decide with one rule whether a file of the artifact ledger is a result, which is a file that a person opens. The paged read and the grouped run count MUST use the same rule. A host and an app MUST have no rule of their own. A file is a result, unless its name or its folder makes it a working file.

#### Scenario: The row and the count agree

- **GIVEN** an analysis with results and with scripts
- **WHEN** a host reads each page of its files
- **THEN** the number of the entries with `isResult` true is equal to `results`

### Requirement: The name or the folder of a file makes it a working file

A file MUST be a working file when its extension is the one of a script, a notebook, a log, or a data file of a program, with no regard to case. One constant of the state module holds the list. Some whole names with no such extension MUST also be in it. A file in `scripts` or `derived` of a chat session or a report session MUST be a working file, at any depth.

#### Scenario: A script, a log, and an interactive plot

- **GIVEN** a step with the outputs `volcano.html`, `de.csv`, `README`, `de.R`, `report.Rmd`, `notes.qmd`, `run.log`, `params.json`, `config.yaml`, `list.txt`, `Makefile`, and `nextflow.config`
- **WHEN** a host reads the files of the analysis
- **THEN** only `volcano.html`, `de.csv`, and `README` are results

#### Scenario: The working files of a chat

- **GIVEN** the files `conversation-sessions/t1/scripts/plot.py`, `conversation-sessions/t1/derived/table.csv`, and `conversation-sessions/t1/table.csv`
- **WHEN** a host reads the files of the analysis
- **THEN** only `conversation-sessions/t1/table.csv` is a result

### Requirement: A finding or a dataset makes a file a result

A file that a finding of the same analysis names with a `file` link MUST be a result, whatever its name, its folder, and the state of the finding. A `deliverable` link MUST NOT change the answer, because it also names the script and the log that support the finding. A folder that is one dataset MUST be a result.

#### Scenario: A finding names a working file

- **GIVEN** `runs/r1/s1/output/scores.json` in analysis `a1` and in analysis `a2`, and a finding of `a1` that names it
- **WHEN** a host reads the files of the two analyses
- **THEN** the file is a result in `a1`, and it is no result in `a2`

#### Scenario: The script and the log of a finding

- **GIVEN** a finding with `deliverable` links to `de.csv`, `de.R`, and `run.log`
- **WHEN** a host reads the files of the analysis
- **THEN** only `de.csv` is a result

#### Scenario: A caveat names a working file

- **GIVEN** `runs/r1/s1/output/run.log`, and an entry of the type `caveat` that names it
- **WHEN** a host reads the files of the analysis
- **THEN** the file is no result

#### Scenario: A folder that is one dataset

- **GIVEN** the dataset `runs/r1/s1/output/cells.zarr`
- **WHEN** a host reads the files of the analysis
- **THEN** the dataset is a result

## MODIFIED Requirements

### Requirement: One read gives the artifact count of each run of a list

The state module MUST give a grouped read that takes a `Querier`, an analysis id, a list of run ids, and a role or `undefined`. It MUST give one entry `{ runId, count, results }` for each run of the list that has a row of the role. `results` is the count of these rows that are a result. `undefined` MUST count each row of the run. A run with no such row MUST have no entry, and a caller reads it as 0. The `count` and the `results` of a run MUST be equal to the `total` and the `results` that the paged read gives for the same run and the same role. A run id that the list holds more than one time MUST give one entry.

The read MUST send one SQL statement for a list that fits in one page of ids. An empty list MUST give an empty result and send no query. A failed query MUST ride the error channel as a `DbError`.

The run-completed card MUST get its artifact count from this read, with the one run of the card and the role `step_output`.

#### Scenario: The counts of a page of runs

- **GIVEN** run `r1` with 3 step outputs, a step summary, and a synthesis, and run `r2` with no file
- **WHEN** the read runs for `[r1, r2]` with the role `step_output`
- **THEN** it gives one entry, `r1` with the count 3
- **AND** with no role it gives `r1` with the count 5

#### Scenario: One statement serves the list

- **WHEN** the read runs for a list of 20 run ids
- **THEN** it sends one query

#### Scenario: A run with only scripts

- **GIVEN** run `r2` whose step outputs are `a.py` and `b.sh`
- **WHEN** the read runs for `[r2]` with the role `step_output`
- **THEN** it gives `r2` with the count 2 and 0 results

### Requirement: One read gives a page of the files of an analysis

The state module MUST give a paged read of the artifact ledger. The read takes a `Querier`, an analysis id, the filters, a sort, a limit, and an offset. It MUST give the entries of one page, `total`, `results`, and `extensionCounts`. `total` is the exact count of the rows that the filters select. `results` is the exact count of these rows that are a result. The two do not depend on the sort, the limit, or the offset.

The read MUST give each ledger row of the analysis that the filters select. This includes a file of a step, a file of a session, and the synthesis of a run. Each entry MUST carry these fields:

- `path`, the workspace-relative path of the item
- `fileKey`, the key of the file in the storage of the host, or `null` before the host stored it
- `size`, in bytes, as a number, or `null` for a synthesis whose size nobody recorded
- `fileType`, the `file_type` of the row, or `null`
- `role`, `step_output`, `step_summary`, or `synthesis`
- `ownerKind`, `run`, `thread`, or `analysis`
- `runId` and `stepId`, the `source_run` and the `source_step` of the row, or `null`
- `threadId`, the owner id of a thread owner, else `null`
- `createdAt`, as the ledger stores it
- `dataset`, the kind, the count of the files, the size, and `otherFiles` of a folder that is one dataset, as `queryDatasets` gives them, or `null` for a file
- `isResult`, whether the file is a result

The extension of a path is the text after the last dot of the file name, in lower case. The file name is the part of the path after the last `/`. A file name has no extension in each of these cases:

- It has no dot.
- Its only dot is its first character.
- It ends with a dot.

Thus `runs/r1/s1/figures/Volcano.PNG` has the extension `png`, and `a.tar.gz` has `gz`. `.bashrc` and `notes.` have no extension.

The filters MUST combine with AND. A filter that is absent MUST select each row:

- `runId` selects the rows whose `source_run` is equal to the value.
- `stepId` selects the rows whose `source_step` is equal to the value.
- `fileType` selects the rows whose `file_type` is equal to the value.
- `q` selects the rows whose path holds the value, with no regard to case. Each character of `q` MUST match only itself, thus `%` and `_` are not wildcards.
- `path` selects the row whose path is equal to the value. Case is significant.
- `under` is the path of a folder with no `/` at its end. It selects each row below the folder at any depth. Case is significant, and each character matches only itself.
- `role` is `step_output`, `step_summary`, or `synthesis`. It selects the rows whose `role` is equal to the value.
- `extensions` is a list of extensions in lower case. It selects the rows whose path has an extension that is in the list. A row with no extension never matches. An empty list MUST select each row.

`extensionCounts` MUST give one entry `{ extension, count }` for each extension that a selected row has. It MUST give one entry with `extension` `null` for the selected rows that have no extension. It MUST give no entry with a count of 0. The entries MUST be in the order of the extension, and the `null` entry MUST come last. The sum of the counts MUST be equal to `total`. The entries do not depend on the sort, the limit, or the offset.

The sort `path` MUST order the entries by path. The sort `recent` MUST order the entries by `created_at`, newest first, and the path MUST break a tie. The read MUST give at most `limit` entries, from the position `offset` of the sort.

The read MUST send one statement, whatever the filters, the limit, and the size of the ledger. Thus the counts and the entries always agree. The statement MUST select the rows of the one analysis through the leading column of the primary key. Thus the read never visits a row of a different analysis. A failed query MUST ride the error channel as a `DbError`.

#### Scenario: The figures that match a text

- **GIVEN** analysis `a1` with `runs/r1/s1/figures/Volcano.png` and `runs/r2/s3/figures/volcano_up.png` of the type `figure`, and `runs/r1/s1/output/volcano.csv` of the type `output`
- **WHEN** the read runs for `a1` with `fileType` `figure` and `q` `VOLCANO`
- **THEN** it gives the two figures in path order, each with its run and its step, and `total` is 2

#### Scenario: A wildcard character matches only itself

- **GIVEN** analysis `a1` with `runs/r1/s1/output/a_b.csv` and `runs/r1/s1/output/axb.csv`
- **WHEN** the read runs with `q` `a_b`
- **THEN** it gives only `runs/r1/s1/output/a_b.csv`

#### Scenario: The newest artifacts come first

- **GIVEN** three rows of analysis `a1` that were registered at different times
- **WHEN** the read runs with the sort `recent`
- **THEN** the newest row comes first

#### Scenario: A page past the end

- **GIVEN** analysis `a1` with 3 ledger rows
- **WHEN** the read runs with a limit of 2 and an offset of 4
- **THEN** it gives no entry, `total` is 3, and the counts of `extensionCounts` sum to 3

#### Scenario: The rows of a different analysis stay out

- **GIVEN** analysis `a1` with `runs/r1/s1/output/x.csv` and analysis `a2` with `runs/r9/s1/output/x.csv`
- **WHEN** the read runs for `a1` with `q` `x.csv`
- **THEN** it gives only the row of `a1`

#### Scenario: An exact path selects one row

- **GIVEN** analysis `a1` with `runs/r1/s1/output/de.csv` and `runs/r2/s1/output/de.csv.bak`
- **WHEN** the read runs with `path` `runs/r1/s1/output/de.csv`
- **THEN** it gives only that row, with the run `r1` and the step `s1`, and `total` is 1

#### Scenario: An exact path is case-sensitive

- **GIVEN** analysis `a1` with `runs/r1/s1/output/de.csv`
- **WHEN** the read runs with `path` `runs/r1/s1/output/DE.csv`
- **THEN** it gives no entry, and `total` is 0

#### Scenario: The figures by their extensions

- **GIVEN** analysis `a1` with `runs/r1/s1/figures/a.PNG`, `runs/r1/s1/output/b.svg`, `runs/r1/s1/output/c.csv`, and `runs/r1/s1/output/README`
- **WHEN** the read runs with `extensions` `png` and `svg`
- **THEN** it gives the two images in path order, and `total` is 2

#### Scenario: The count of each extension of a run

- **GIVEN** run `r1` of analysis `a1` with `runs/r1/s1/figures/a.png`, `runs/r1/s1/figures/b.PNG`, `runs/r1/s1/output/c.csv`, and `runs/r1/s1/output/README`
- **AND** run `r2` with `runs/r2/s1/output/d.csv`
- **WHEN** the read runs with `runId` `r1` and a limit of 1
- **THEN** it gives one entry, and `total` is 4
- **AND** `extensionCounts` is `csv` with 1, `png` with 2, and `null` with 1, in this order

#### Scenario: The counts follow the filters

- **GIVEN** analysis `a1` with `runs/r1/s1/figures/a.png` and `runs/r1/s1/output/c.csv`
- **WHEN** the read runs with `extensions` `png`
- **THEN** `extensionCounts` is `png` with 1 only

#### Scenario: The run outputs of an analysis

- **GIVEN** analysis `a1` with two `step_output` rows and the synthesis of run `r1`, and one `step_output` row of run `r2`
- **WHEN** the read runs for `a1` with `role` `step_output` and no `runId`
- **THEN** it gives the three run outputs, and `total` is 3
- **AND** `extensionCounts` counts only the three run outputs
- **AND** `total` is equal to the sum of the counts that the grouped run count gives for `r1` and `r2` with the same role

#### Scenario: The synthesis of a run

- **GIVEN** the rows of the scenario above
- **WHEN** the read runs for `a1` with `role` `synthesis`
- **THEN** it gives only the synthesis of `r1`, with `ownerKind` `run`, `runId` `r1`, and `stepId` `null`, and `total` is 1

#### Scenario: The files below a folder

- **GIVEN** analysis `a1` with `cells/a.csv`, `cells/deep/b.csv`, `cells.csv`, and `Cells/d.csv` in `runs/r1/s1/output`
- **WHEN** the read runs with `under` `runs/r1/s1/output/cells`
- **THEN** it gives `cells/a.csv` and `cells/deep/b.csv`, and `total` is 2

#### Scenario: The statement count does not grow with the page

- **WHEN** the read runs with a limit of 1, with a limit of 200 and each filter, and with an offset past the end
- **THEN** each read sends one statement

#### Scenario: A session file gives its owner

- **GIVEN** analysis `a1` with the session row `report-sessions/t-1/derived/by_group.csv` of the owner thread `t-1`, the session row `notes/summary.md` of the owner analysis, and a `step_output` row of run `r1`
- **WHEN** the read runs for `a1` with `role` `step_output`
- **THEN** it gives the three rows, and `total` is 3
- **AND** the row of `by_group.csv` has `ownerKind` `thread`, `threadId` `t-1`, and `runId` and `stepId` `null`
- **AND** the row of `notes/summary.md` has `ownerKind` `analysis` and `threadId` `null`
- **AND** the row of run `r1` has `ownerKind` `run` and `threadId` `null`

#### Scenario: A dataset of a step

- **GIVEN** a step that wrote `output/de.csv` and the store `output/cells.zarr` of 21 files
- **WHEN** the read runs for the step
- **THEN** it gives two entries, and only the entry of the store has a `dataset`, with the kind `zarr` and 21 files

#### Scenario: The results of a run

- **GIVEN** run `r1` of analysis `a1` with `runs/r1/s1/output/de.csv`, `runs/r1/s1/output/volcano.html`, `runs/r1/s1/scripts/de.py`, and `runs/r1/s1/output/params.json`
- **WHEN** the read runs with `runId` `r1` and a limit of 1
- **THEN** `total` is 4, and `results` is 2

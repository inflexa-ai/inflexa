## MODIFIED Requirements

### Requirement: The workspace read tools of a step record their reads

When a sandbox step has a collector, `read_file`, `grep`, `read_file_regions`, and the `read_table`, `read_pdf`, and `list_archive` script tools MUST put each file that they read into their call record, as an analysis-relative path, with the version of the file and the size of the whole file. The `foldCallRecord` of the tool MUST track each read with `trackInputAccess`, under the mount root `/{analysisId}` of `execute_command`. Thus an exec and a read tool give one input for one file, and a replay rebuilds the same inputs.

#### Scenario: A read_file of a data file gives a data input

- **GIVEN** a step agent with a collector
- **WHEN** the agent reads the whole file `/{analysisId}/data/inputs/f1/counts.csv` with `read_file`
- **THEN** the collector tracks the input `/{analysisId}/data/inputs/f1/counts.csv` with `source: "input"` and the SHA-256 of the bytes that the tool read

#### Scenario: An exec and a read tool give one input

- **WHEN** the agent reads a file with `read_file`, and an exec frame reports a read of the same file
- **THEN** the collector tracks one input for the file

#### Scenario: A read of the first lines

- **WHEN** the agent reads the first lines of a file with `read_file`
- **THEN** the record has the size of the whole file, and no hash of the bytes

### Requirement: A read tool records only the files whose content it gives

`read_file` MUST record a read that gave text to the agent, and no `binary`, `not_found`, or `out_of_scope` result. `grep` MUST record each file whose lines the result returns. `read_table`, `read_pdf`, and `list_archive` MUST record the `reads` of their call record, which `run_script` folds into the tool. `read_file_regions` MUST record the table whose rows a region counts, and no file whose rows it did not count. `workspace_search`, `list_files`, and `file_stat` MUST record nothing, because they give no content of a file.

#### Scenario: grep records the files that its result returns

- **WHEN** the agent greps a directory where one file has a match and one file has none
- **THEN** the collector tracks only the file with the match

#### Scenario: A read_pdf in a script gives an input

- **WHEN** the agent calls `read_pdf` in a `run_script` script, and the loop folds the record of `run_script`
- **THEN** the collector tracks the PDF with the SHA-256 of its bytes

#### Scenario: read_file_regions records the table that it counted

- **WHEN** the agent reads the regions of a table with a region of rows, and then the regions of an image
- **THEN** the collector tracks only the table

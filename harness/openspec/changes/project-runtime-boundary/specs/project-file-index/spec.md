# Spec Delta

## Purpose

Defines the file index of a project: one row for each file that an analysis of
the project made or a profile annotated, for each summary and synthesis, and for
each pattern of a profile, with real columns, an embedded text of the facts of
the row, and a search over the view of a session.

## ADDED Requirements

### Requirement: The index of a project holds the rows of its analyses and of its sources

The harness SHALL keep one file index for the analyses of a project and for the sources that projects attach. Each row SHALL have one owner: an analysis, with the project of the scope that wrote it, or a source, with no project. A row SHALL hold its facts in columns (see design.md, section Schema) and its embedding.

#### Scenario: A step output is a row of its analysis

- **WHEN** step `de` of run `r1` of analysis `A` of project `P` writes `output/de.csv`
- **THEN** the index holds a row of `A` under `P`, with the type `output`, the entry `runs/r1/de/output/de.csv`, the owner kind `run`, the run `r1`, and the step `de`

#### Scenario: A source profile row has no project

- **WHEN** the profile of the source `src1` indexes its group `raw-fastq`
- **THEN** the index holds a row of `src1` with no project, with the type `input-group`

### Requirement: The embedded text is the facts of the row

The embedded text of a file row SHALL be its path, its data type and format, its bundle title and step title, its description, and the column names of a table, each present part joined with ` | `. It SHALL hold no byte of the file beyond the header that gives the column names, and no stand-in sentence for a missing description.

#### Scenario: A table embeds its column names

- **GIVEN** a step output `output/de.csv` whose header is `gene,log2FoldChange,padj`, with the description `Differential expression of treated against control`
- **WHEN** the pipeline indexes it
- **THEN** the embedded text names the path, `csv`, the step title, the description, and the three column names

#### Scenario: A file with no description gets no stand-in

- **GIVEN** a step output that the step agent did not describe
- **WHEN** the pipeline indexes it
- **THEN** the embedded text holds its path, its type, and its step title, and no sentence that says that a description is missing

### Requirement: A raw file is indexed with a deterministic text and stays out of the default search

A file whose extension is `.log`, `.h5ad`, `.rds`, `.pkl`, or `.npz` SHALL get the tier `raw`, a script or a notebook SHALL get the tier `supporting`, and no rule SHALL give the tier `headline`. The step agent SHALL get no metadata request for a raw file. A search SHALL give a raw row only when the call asks for raw rows.

#### Scenario: A log file is not described by the model

- **GIVEN** a step that writes `logs/run.log` and `output/de.csv`
- **WHEN** the step agent gets its metadata request
- **THEN** the request names `output/de.csv` and not `logs/run.log`, and the index holds a raw row for `logs/run.log`

#### Scenario: The default search leaves out raw rows

- **GIVEN** a raw row for `logs/run.log`
- **WHEN** an agent searches for `run log` with no option
- **THEN** the hits hold no raw row
- **AND** the same search with raw rows asked gives the row of `logs/run.log`

### Requirement: A file that the conversation writes is indexed when it is written

The harness SHALL index each file that the conversation agent writes and each file that a script derives, after its ledger row, with the owner kind of the ledger row, its deterministic facts, and the column names of a table. A failure SHALL be logged and SHALL NOT fail the write.

#### Scenario: A derived table is searchable

- **WHEN** a script of the conversation of analysis `A` writes the derived table `conversation-sessions/t1/top.csv`
- **THEN** a search of `A` for a column name of that table gives the row of that path

### Requirement: The search reads the rows that the view holds

`workspace_search` SHALL read, in one statement, the rows of the own analysis, the rows of the project of the scope whose analysis the readable set holds, and the rows of each source of the view. It SHALL drop each row of another embedding width. A session of a source scope SHALL read the rows of its source only. Before it returns, the search SHALL ask the port for the analyses of its hits that the list does not name, and SHALL drop each hit whose analysis the view does not name.

#### Scenario: A search finds the output of another analysis of the project

- **GIVEN** analyses `A` and `B` of project `P`, a person who can read both, and a row of `B` for `runs/r1/de/output/de.csv`
- **WHEN** the conversation agent of `A` searches for `differential expression`
- **THEN** a hit gives the path `/B/runs/r1/de/output/de.csv` with `fromAnalysis` of `B`

#### Scenario: A search does not reach an analysis that the person cannot read

- **GIVEN** a row of analysis `C` of project `P`, and a view of `A` whose readable set is `allExcept` with `C`
- **WHEN** the conversation agent of `A` searches
- **THEN** no hit names `C`

#### Scenario: A search does not reach another project

- **GIVEN** a row of analysis `D` of project `Q`
- **WHEN** the conversation agent of `A` of project `P` searches
- **THEN** no hit names `D`

#### Scenario: A search finds the profile rows of the sources of the view

- **GIVEN** a view that names the source `src1`, and a group row of `src1`
- **WHEN** the conversation agent searches for that group
- **THEN** a hit gives the group of `src1` with its facts

### Requirement: An exact match on the path and the column names comes first

The search SHALL first match the query, with no regard to case, as a substring of the path of a row or as one of its column names, on the same filter, and SHALL give those hits first. The semantic hits SHALL fill the rest up to the limit, with no hit twice.

#### Scenario: A column name finds its table

- **GIVEN** a row of a table with the column `padj`
- **WHEN** an agent searches for `padj`
- **THEN** the first hit is that table, with the match kind `column`

### Requirement: A hit shows the facts of its row, never the embedded text

A file hit SHALL give the canonical path (`/{analysisId}/...` or `/project/{sourceId}/...`), the type, the score and the kind of the match, the description cut to 400 characters, the bundle title, the run and the step, the size, the data type and the format, and the marker `fromAnalysis` for a row of another analysis. A pattern hit SHALL give its owner and its facts in place of a path. A hit SHALL NOT give the embedded text.

#### Scenario: An own hit has no marker

- **WHEN** the conversation agent of `A` gets a hit of a row of `A`
- **THEN** the hit has no `fromAnalysis`, and it has no embedded text

### Requirement: The rows of an analysis follow its project

Where the harness takes a scope from a host, it SHALL move the rows of the analysis to the project of the scope when they name another project. An embedder that moves an analysis to another project outside a turn SHALL call `moveFileIndexToProject({ analysisId, projectId })`, which moves the rows at once.

#### Scenario: A moved analysis is searched in its new project

- **GIVEN** analysis `A` with rows under project `P`, which the embedder moved to project `Q`
- **WHEN** a host opens a turn of `A` with a scope of `Q`
- **THEN** the rows of `A` name `Q`, and a search of an analysis of `Q` can give them

#### Scenario: An embedder moves the rows when it moves the analysis

- **GIVEN** analysis `A` with rows under project `P`
- **WHEN** the embedder moves `A` to project `Q` and calls `moveFileIndexToProject`
- **THEN** a search of `Q` can give the rows of `A`, and a search of `P` gives none

### Requirement: The rows of an old release move into the index of the project

When the harness first takes a scope of an analysis that has a per-analysis table of an old release, a durable workflow keyed by the analysis SHALL move the rows of that table into the index under the project of the scope, with a new embedding of the composed text, and SHALL drop the table. A second start SHALL do nothing.

#### Scenario: An old output stays findable

- **GIVEN** an analysis `A` with a `search_A` table of an old release that holds the output `runs/r1/de/output/de.csv`
- **WHEN** a host opens a turn of `A` with a scope of project `P`, and the move ends
- **THEN** a search of `A` gives `/A/runs/r1/de/output/de.csv`, and the table `search_A` is gone

### Requirement: A removal deletes the rows

The purge of an analysis SHALL delete the rows of the analysis and drop its old table. The removal of a source profile SHALL delete the rows of the source.

#### Scenario: A removed source leaves no hit

- **WHEN** the embedder calls `removeSourceProfile` for `src2`
- **THEN** the index holds no row of `src2`

### Requirement: The writers of the index are harness code paths

The file index SHALL be written only by the post-step pipeline, the run agent, the analysis profile, the source profile, the session ledger, and the move of the rows of an old release. A profile SHALL replace only the profile rows of its owner. No agent SHALL have a tool that writes the index. A failure of the index SHALL NOT fail a step, a write, or a profile.

#### Scenario: Sandbox agents have no index tool

- **WHEN** the tools of a sandbox agent are inspected
- **THEN** no tool writes the index

#### Scenario: A profile replaces only its own rows

- **GIVEN** the rows of the profiles of the sources `src1` and `src2`
- **WHEN** the profile of `src1` indexes again
- **THEN** the rows of `src2` stay

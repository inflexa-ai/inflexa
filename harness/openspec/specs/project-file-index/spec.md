# project-file-index Specification

## Purpose
Defines the file index of a project: one row for each file that an analysis of
the project made or a profile annotated, for each summary and synthesis, and for
each pattern of a profile, with real columns, an embedded text of the facts of
the row, and a search over the view of a session.

## Requirements

### Requirement: The index of a project holds the rows of its analyses and of its sources

The harness SHALL keep one file index for the analyses of a project and for the sources that projects attach. Each row SHALL have one owner: an analysis or a source. The harness SHALL hold the project of an analysis in one record of the analysis, not in its rows, and a source SHALL have no project. Each row of an analysis SHALL have the record of its analysis. A row SHALL hold its facts in columns (see design.md, section Schema) and its embedding.

#### Scenario: A step output is a row of its analysis

- **WHEN** step `de` of run `r1` of analysis `A` of project `P` writes `output/de.csv`
- **THEN** the index holds a row of `A`, and the record of `A` names `P`, with the type `output`, the entry `runs/r1/de/output/de.csv`, the owner kind `run`, the run `r1`, and the step `de`

#### Scenario: A source profile row has no project

- **WHEN** the profile of the source `src1` indexes its group `raw-fastq`
- **THEN** the index holds a row of `src1` with no project, with the type `input-group`

### Requirement: The embedded text is the facts of the row

The embedded text of a file row SHALL be its path, its kind and format, its bundle title and step title, its description with its warning, and the column names of a table, each present part joined with ` | `. It SHALL hold no byte of the file beyond the header that gives the column names, and no stand-in sentence for a missing description.

#### Scenario: A table embeds its column names

- **GIVEN** a step output `output/de.csv` whose header is `gene,log2FoldChange,padj`, with the description `Differential expression of treated against control`
- **WHEN** the pipeline indexes it
- **THEN** the embedded text names the path, `csv`, the step title, the description, and the three column names

#### Scenario: A file with no description gets no stand-in

- **GIVEN** a step output that the step agent did not describe
- **WHEN** the pipeline indexes it
- **THEN** the embedded text holds its path, its type, and its step title, and no sentence that says that a description is missing

### Requirement: A raw file is indexed with a deterministic text and stays out of the default search

A file whose extension is `.log`, `.h5ad`, `.rds`, `.pkl`, or `.npz` SHALL get the tier `raw` when no note speaks for it, a script or a notebook SHALL get the tier `supporting`, and no rule SHALL give the tier `headline`. A file with its own note SHALL NOT be raw. The note of a group of outputs SHALL be one row of the type `output-group`, and the rows of its files SHALL hold their facts and the key of the row of the group. A file with its own note SHALL be a hit of its own, also when a group holds it. The row of a group and the files that only its note covers SHALL give one hit by similarity: the row of the group, or its nearest file when the search finds no row of the group, for example because the types of the call leave it out. A file of a group SHALL also be a hit when the query equals one of its column names or is a part of its path. The key of a group and the key of a dataset SHALL hold their kind. The count of a group SHALL hold only the files that the step registered, and a group with none SHALL have no row. A search SHALL give a raw row only when the call asks for raw rows.

#### Scenario: A log file is not described by the model

- **GIVEN** a step that writes `logs/run.log` and `output/de.csv`, and a step agent that gives a note on the table only
- **WHEN** the pipeline indexes the files
- **THEN** the index holds a raw row for `logs/run.log`, with its facts and no description

#### Scenario: An object with a note is in the default search

- **GIVEN** a step that writes `output/clustered.h5ad` and `output/tmp.rds`, with a note on the first file only
- **WHEN** an agent searches for the clustered cells with no option
- **THEN** the hits hold `output/clustered.h5ad` and not `output/tmp.rds`

#### Scenario: Equal outputs give one hit

- **GIVEN** a step with 40 plots and one note on their group
- **WHEN** an agent searches for the text of the note
- **THEN** the hits hold one row for the group, with the pattern and the count of its files, and no row for a plot
- **AND** a search for the name of one plot gives that plot

#### Scenario: A group with no row stays findable

- **GIVEN** a step with 40 plots and one note on their group, and an index that holds the rows of the plots and no row of the group
- **WHEN** an agent searches for the content of the plots
- **THEN** the hits hold one plot, the nearest one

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

`workspace_search` SHALL read, in one statement, the rows of the own analysis, the rows of every other analysis of the project of the scope, and the rows of each index root of the view. It SHALL drop each row of another embedding width. A session of an index root scope SHALL read the rows of its index root only. Before it returns, the search SHALL ask the port for the analyses of its hits that the list does not name, and SHALL drop each hit whose analysis the view does not name.

#### Scenario: A search finds the output of another analysis of the project

- **GIVEN** analyses `A` and `B` of project `P`, a person who can read both, and a row of `B` for `runs/r1/de/output/de.csv`
- **WHEN** the conversation agent of `A` searches for `differential expression`
- **THEN** a hit gives the path `/B/runs/r1/de/output/de.csv` with `fromAnalysis` of `B`

#### Scenario: A search does not reach another project

- **GIVEN** a row of analysis `D` of project `Q`
- **WHEN** the conversation agent of `A` of project `P` searches
- **THEN** no hit names `D`

#### Scenario: A search finds the profile rows of the index roots of the view

- **GIVEN** a view that names the index root `src1`, and a group row of `src1`
- **WHEN** the conversation agent searches for that group
- **THEN** a hit gives the group of `src1` with its facts

### Requirement: The search ranks each row of its reach, within a stated bound

The search SHALL rank each row of its reach by the exact match and the cosine distance, with no approximate index, thus its cost grows with the rows of the reach. The harness SHALL state a bound of 50,000 rows for the reach of one search (design, decision 7). When a search ranks more rows than the bound, the harness SHALL log a warning with the count of the rows and the project.

#### Scenario: A project past the bound is visible

- **GIVEN** a project whose reach holds more than 50,000 rows
- **WHEN** an agent of the project searches
- **THEN** the search gives its hits, and a warning names the project and the count of the rows

### Requirement: An exact match on the path and the column names comes first

The search SHALL first match the query, with no regard to case, as a substring of the path of a row or as one of its column names, on the same filter, and SHALL give those hits first. The semantic hits SHALL fill the rest up to the limit, with no hit twice.

#### Scenario: A column name finds its table

- **GIVEN** a row of a table with the column `padj`
- **WHEN** an agent searches for `padj`
- **THEN** the first hit is that table, with the match kind `column`

### Requirement: A hit shows the facts of its row, never the embedded text

A file hit SHALL give the canonical path (`/{analysisId}/...` or `/project/{indexRootId}/...`), the type, the score and the kind of the match, the description cut to 400 characters, the bundle title, the run and the step, the size, the data type and the format, and the marker `fromAnalysis` for a row of another analysis. A pattern hit SHALL give its owner and its facts in place of a path. A hit SHALL NOT give the embedded text.

#### Scenario: An own hit has no marker

- **WHEN** the conversation agent of `A` gets a hit of a row of `A`
- **THEN** the hit has no `fromAnalysis`, and it has no embedded text

### Requirement: The rows of an analysis follow its project

Where the harness takes a scope from a host, it SHALL set the record of the analysis to the project of the scope when the record names another project. A move SHALL be one update of the record of the analysis, SHALL change no row of the index, and SHALL write nothing when the record names the project. An embedder that moves an analysis to another project outside a turn SHALL call `moveFileIndexToProject({ analysisId, projectId })`, which moves the analysis at once.

#### Scenario: A moved analysis is searched in its new project

- **GIVEN** analysis `A` with rows, whose record names project `P`, which the embedder moved to project `Q`
- **WHEN** a host opens a turn of `A` with a scope of `Q`
- **THEN** the record of `A` names `Q`, a search of an analysis of `Q` can give the rows of `A`, and no row of `A` changed

#### Scenario: An embedder moves the analysis when it moves it to another project

- **GIVEN** analysis `A` with rows, whose record names project `P`
- **WHEN** the embedder moves `A` to project `Q` and calls `moveFileIndexToProject`
- **THEN** a search of `Q` can give the rows of `A`, and a search of `P` gives none

### Requirement: A write of the rows of an analysis does not move it

A write of the rows of an analysis SHALL make the record of the analysis only when the analysis has none. A writer whose scope started before a move SHALL NOT move the analysis back.

#### Scenario: A writer of the old project does not move the analysis back

- **GIVEN** analysis `A` that moved from project `P` to project `Q`, and a run of `A` that started under `P`
- **WHEN** the run writes rows of `A`
- **THEN** the record of `A` names `Q`, and a search of `P` gives no row of `A`

### Requirement: The rows of an old release move into the index of the project

When the harness first takes a scope of an analysis that has a per-analysis table of an old release, a durable workflow keyed by the analysis SHALL move the rows of the files of its runs (the types `output`, `summary`, and `synthesis`) into the index under the analysis, with a new embedding of the composed text, and SHALL drop the table. It SHALL leave out the rows of a data profile, because the next profile of the analysis writes them. A second start SHALL do nothing. A move that ends with no success SHALL get a new attempt at the next open of the analysis, up to three attempts.

#### Scenario: An old output stays findable

- **GIVEN** an analysis `A` with a `search_A` table of an old release that holds the output `runs/r1/de/output/de.csv`
- **WHEN** a host opens a turn of `A` with a scope of project `P`, and the move ends
- **THEN** a search of `A` gives `/A/runs/r1/de/output/de.csv`, and the table `search_A` is gone

#### Scenario: A failed move starts again

- **GIVEN** an analysis `A` whose move of `search_A` ended in an error
- **WHEN** a host opens a turn of `A` again
- **THEN** a new move of `search_A` starts, and a search of `A` gives its old outputs when it ends

### Requirement: A removal deletes the rows

The purge of an analysis SHALL delete the rows of the analysis and its record, and drop its old table. The removal of a source profile SHALL delete the rows of the source, also the rows that an attempt of the profile writes after the removal: a replace of a source with no profile row SHALL write nothing.

#### Scenario: A removed source leaves no hit

- **WHEN** the embedder calls `removeIndexRootProfiles` for `src2`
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

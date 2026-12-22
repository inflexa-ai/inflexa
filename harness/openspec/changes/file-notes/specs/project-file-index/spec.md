# Spec Delta

## MODIFIED Requirements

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

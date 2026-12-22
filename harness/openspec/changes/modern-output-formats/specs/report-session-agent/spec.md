# Spec Delta

## MODIFIED Requirements

### Requirement: The read-only roster holds no sandbox tool
The roster of the agent MUST hold: the workspace read tools (`read_file`, `list_files`, `file_stat`, and `grep`), the workspace search, `inspect_run`, `inspect_data_profile`, the authoring tools, the pinned-artifact listing tool, and the render-and-preview tool. The roster MUST NOT hold a planner, a run launcher, a working-memory write, or a sandbox mutate surface. Thus no tool starts a run, no tool changes an analysis, and no tool starts a sandbox.

With no input, the listing tool MUST give the pinned artifacts in a deterministic order: the path and the file type of each artifact. For a `.csv`, a `.tsv`, or a `.parquet` artifact, the entry also gives the count of the header columns, from a bounded read of the header. The header of a parquet file is its footer, and it MUST decode in a decode worker. One listing MUST hold at most one decode slot. The names of one artifact MUST hold at most 16 KiB of JSON, and the count MUST count each column. The listing MUST also give the pinned citation ids. The listing is bounded, and a truncated listing MUST carry the total count and a truncation marker.

The listing MUST NOT give a hash, because a reference names the path alone and the session stamps the hash. The listing MUST NOT give the names of the columns. A wide table can have hundreds of columns, and the listing stays in the context of each later request.

With a `path`, the listing tool MUST give that one artifact with the outcome `artifact`: the path, the file type, the count of the header columns, and their names. A path that the pin does not hold MUST give the outcome `not-pinned`, with the path. A header that the bounded read cannot parse whole gives no columns and no count. An unreadable header gives no columns and no error, because absence is a normal condition.

The listing MUST give each pinned citation as its key with the short citation beside it, when the pinned record carries one. Thus the agent reads which id is which paper, and it composes a citation block with no guess. A key with no record lists bare, because absence is a normal condition.

#### Scenario: The roster holds no run starter
- **WHEN** the assembled agent lists its tools
- **THEN** no tool id of the run-starter set or the mutate set is present

#### Scenario: The analysis read surface is present
- **WHEN** the assembled agent lists its tools
- **THEN** the workspace read tools, the search, the run inspection, and the data-profile inspection are present

#### Scenario: The listing gives the pinned set with columns
- **WHEN** the agent calls the listing tool with no input, in a session whose snapshot pins a CSV artifact
- **THEN** the entry carries the path, the file type, and the count of the header columns, and no hash and no column name

#### Scenario: A path gives the header columns
- **WHEN** the agent calls the listing tool with the path of a pinned CSV artifact
- **THEN** the outcome is `artifact`, with the path, the file type, the count of the header columns, and their names

#### Scenario: A path outside the pin gives not-pinned
- **WHEN** the agent calls the listing tool with a path that the snapshot does not pin
- **THEN** the outcome is `not-pinned`, with that path

#### Scenario: An unreadable artifact still lists
- **WHEN** the snapshot pins a path whose bytes are absent from the disk
- **THEN** the result carries the path, with no columns, no count, and no error

#### Scenario: A large pinned set truncates with a marker
- **WHEN** the snapshot pins more artifacts than the listing bound
- **THEN** the result carries the bounded listing, the total count, and the truncation marker

#### Scenario: The listing names the paper beside the key
- **WHEN** the agent calls the listing tool in a session whose pin records `Hugo et al. 2016` under `pmid:26997480`
- **THEN** the listed citation carries the key and the short citation

#### Scenario: The roster holds no sandbox tool
- **WHEN** the assembled agent lists its tools
- **THEN** no tool runs a command in a sandbox, and `derive_table` is not present

#### Scenario: A parquet table gives its columns

- **WHEN** the agent calls the listing tool with the path of a pinned parquet artifact
- **THEN** the outcome is `artifact`, with the count of its columns and their names

#### Scenario: A listing of parquet tables holds one decode slot

- **WHEN** the agent lists a session that pins some parquet artifacts
- **THEN** their headers decode one at a time

#### Scenario: A table with very long column names

- **WHEN** the agent gives the path of a table whose column names pass 16 KiB of JSON
- **THEN** `columns` gives the first names that fit, and the count counts each column

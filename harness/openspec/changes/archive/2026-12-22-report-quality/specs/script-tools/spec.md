## MODIFIED Requirements

### Requirement: describe gives the full description of a script tool

In a script, `await describe("<name>")` MUST give the full description and the input type of the script tool with that id. A name that is not the id of a script tool MUST throw an `Error` that lists the ids of the script tools.

The input type with the meaning of each field has a limit of 16,000 characters. Where a tool is over the limit, `describe` MUST NOT give `unknown` in its place. It MUST say that the type is too long, give each field with its path and the first sentence of its meaning, and say how to read one field: `await describe("<name>.<path>")`. That call MUST give the type and the full meaning of the field. Where two shapes of a union hold a field of the same name, the list MUST hold one line for the name, and the read of the field MUST give each distinct definition. A field that is over the limit gives its own fields in the same way. Where a list of fields is over the limit, it MUST say how many fields it leaves out. A path that names no field MUST throw an `Error` that lists the fields of the last part that the path reaches.

Where the input type of a tool with no prose is over the limit, the catalog of `run_script` MUST say that `describe` gives the fields.

#### Scenario: The description and the input type of one tool

- **WHEN** a script returns `await describe("search_gene")`
- **THEN** the value holds `Batch up to 200 identifiers.` and `identifiers: Array<string>`

#### Scenario: A large tool gives its fields

- **GIVEN** the tools of a report session, where the input type of `add_block` with its prose is over the limit
- **WHEN** a script returns `await describe("add_block")`
- **THEN** the value says that the type is too long, and it holds a line for `block.chartType` and a line for `block.encoding.risk`
- **AND** the value does not hold `args: unknown`

#### Scenario: One field of a large tool

- **WHEN** a script returns `await describe("add_block.block.encoding.risk")`
- **THEN** the value holds the full meaning of the field

#### Scenario: A field that two block kinds define

- **WHEN** a script returns `await describe("add_block.block.binding")`
- **THEN** the value holds each distinct definition of the field

#### Scenario: A path that names no field

- **WHEN** a script returns `await describe("add_block.block.axis")`
- **THEN** the call throws an `Error` that lists the fields of `block`

### Requirement: A script writes only derived files of its session

`write_derived` and `render_chart` MUST write only into `derived/` of the scratch directory of the session, under one file name with no directory. A name MUST hold one file for the life of the session: the same bytes again pass with no write, and other bytes are refused. A derived file MUST hold at most 16 MiB, and one session at most 256 MiB. `write_derived` MUST write text, or rows as CSV, TSV, or JSON by the extension of the name. Rows under a name with no extension MUST land as a CSV file with the extension `.csv`.

#### Scenario: Other bytes under a name are refused

- **GIVEN** a derived file `notes.md` with the text `one`
- **WHEN** a script writes `notes.md` with the text `two`
- **THEN** the call throws an Error that says that the session holds a different `notes.md`, and the file keeps `one`

#### Scenario: Rows as CSV

- **WHEN** a script writes the rows `{ gene: "TP53", note: "a, b" }` and `{ gene: "FLT3", note: null }` as `top.csv`
- **THEN** the file holds `gene,note`, `TP53,"a, b"`, and `FLT3,`

#### Scenario: Rows under a name with no extension

- **WHEN** a script writes rows as `top_genes`
- **THEN** the file is `derived/top_genes.csv`, and the call gives that path

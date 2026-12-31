# script-tools Specification

## Purpose
Defines script tools: the tools that an agent calls from one JavaScript script through the `run_script` tool, and that no request declares. It holds the declaration on the agent, the tool that the loop adds, and the script API. It also holds the isolation, the limits, the result, and the durable step of a script, the file tools and the scratch directory of a script, its provenance, its display, its metrics, and the script tools of the conversation agent.

## Requirements

### Requirement: An agent declares its script tools, and the loop adds run_script

`AgentDefinition` MUST have the optional field `scriptTools`. At the open of each conversation, the loop MUST add the tool `run_script` after each tool of an agent that has script tools. A request MUST declare `run_script`, and it MUST NOT declare a script tool. An agent with no script tools, or with an empty list, MUST get no `run_script`, and its tools MUST NOT change.

#### Scenario: run_script comes after the tools of the agent

- **GIVEN** an agent with the tool `pubmed` and the script tool `search_gene`
- **WHEN** the loop opens a conversation of the agent
- **THEN** the tools of the conversation are `pubmed` and `run_script`, in that order

#### Scenario: An agent with no script tools stays as it is

- **WHEN** the loop opens a conversation of an agent with no script tools, or with an empty list
- **THEN** the agent has no `run_script`, and its tools do not change

#### Scenario: A request declares run_script and no script tool

- **GIVEN** an agent with the tool `search_gene` and the script tool `pubmed`
- **WHEN** the loop sends the first request of a run
- **THEN** the request declares `search_gene` and `run_script`, and it does not declare `pubmed`

### Requirement: A script tool asks no approval and starts no workflow

A script runs as one tool call. Thus no surface can ask the user about a nested call, and a nested call cannot start a child workflow. The loop MUST throw at the open of a conversation when a script tool of the agent has an approval hook or starts a workflow. The error MUST name the tool and the agent. A step that did not complete runs its whole script again, thus a script tool that writes MUST accept the same write again, or the agent MUST refuse the second run of the script.

#### Scenario: A script tool with an approval hook

- **GIVEN** an agent `a` with the script tool `write_note`, which has an approval hook
- **WHEN** the loop opens a conversation of the agent
- **THEN** the loop throws `the script tool write_note of agent a asks an approval or starts a workflow`

### Requirement: A tool that is its own durable step is no script tool

A script is one durable step, and each nested call runs inside it. A tool whose call must be its own step, for example an exec whose id comes from its step, MUST declare it. The loop MUST throw at the open of a conversation when a script tool of the agent declares it. The error MUST name the tool and the agent.

#### Scenario: An exec tool as a script tool

- **GIVEN** an agent `a` with the script tool `execute_command`, which is its own step
- **WHEN** the loop opens a conversation of the agent
- **THEN** the loop throws `the script tool execute_command of agent a must run as its own durable step`

### Requirement: The catalog gives the result type of a script tool

A tool MAY declare the schema of its ok value. The value MUST then hold each field of the schema. The catalog of `run_script` MUST show the result type of such a tool in its signature, and `unknown` for a tool with no schema or with a type too long for the catalog. `describe` MUST give the full type.

A signature of the catalog MUST NOT hold the prose of a schema: the keywords `description` and `examples`. A field with the name `description` or `examples` is no keyword, and the signature MUST keep it.

#### Scenario: A typed tool in the catalog

- **GIVEN** a script tool `count_genes` whose ok value is `{ count: number }`
- **WHEN** the loop builds `run_script`
- **THEN** the catalog holds `count_genes(args: { set: string; }): Promise<{ count: number; }>;`

#### Scenario: A field with the name of a prose keyword

- **GIVEN** a script tool `add_term` whose ok value is `{ description: string }`, with a text on the field
- **WHEN** the loop builds `run_script`
- **THEN** the signature of `add_term` holds `Promise<{ description: string; }>`, and the catalog does not hold the text of the field

### Requirement: The description of run_script is the script API and a catalog of the script tools

The description of `run_script` MUST give the script API, and then one catalog line for each script tool: the id of the tool and the first sentence of its description. The rest of the description of a script tool MUST stay out of it. The description MUST be a function of the script tools only. Thus each request of a conversation declares the same `run_script`, and the prompt cache of the provider holds.

#### Scenario: The catalog holds the first sentence only

- **GIVEN** the script tool `search_gene`, with the description "Resolve gene identifiers against Ensembl. Batch up to 200 identifiers.", and the script tool `pubmed`
- **WHEN** `run_script` is built over the two tools
- **THEN** its description holds `- search_gene: Resolve gene identifiers against Ensembl.` and `- pubmed: Search PubMed.`
- **AND** it does not hold `Batch up to 200 identifiers.`

### Requirement: A script calls a script tool as a function

In a script, `await tools.<name>(args)` MUST parse `args` with the input schema of the tool. Then it MUST run the `execute` of the tool with the context of the `run_script` call, and give the JSON of the ok value. A script MUST be able to run calls at the same time with `Promise.all`.

#### Scenario: Parallel calls

- **WHEN** a script calls `search_gene` and `pubmed` in one `Promise.all`, prints the gene symbols, and returns the PMIDs that it keeps
- **THEN** the result is `ok: true`, with the printed line as `output` and the kept PMIDs as `value`
- **AND** `calls` holds `search_gene` and `pubmed`, each with `ok: true`

### Requirement: A failed nested call is an Error that the script can catch

When the input schema of the tool refuses a call, the call MUST throw a JavaScript `Error` that names the tool and the field. The tool MUST NOT run. A call whose tool gives an error MUST throw an `Error` whose message is the id of the tool and the text of the error. A script MUST be able to catch each such `Error`. `calls` MUST hold each failed call with `ok: false`.

#### Scenario: A failed call is an Error that the script catches

- **GIVEN** a `pubmed` call whose tool gives the error "PubMed is unavailable"
- **WHEN** the script catches the error and prints its message
- **THEN** the output is `caught: pubmed: PubMed is unavailable`, and `calls` holds `pubmed` with `ok: false`

#### Scenario: An input that the schema refuses

- **WHEN** a script calls `search_gene` with an empty `identifiers` list, and does not catch the error
- **THEN** the result is `ok: false`, its error holds `search_gene: identifiers:`, and `calls` holds `search_gene` with `ok: false`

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

### Requirement: Only what a script prints and returns reaches the model

The result of `run_script` MUST be an ok result with the fields `ok`, `output`, `value`, `error`, `calls`, `script`, and `files`. `output` is the printed text, in order. `value` is the JSON of the returned value. `calls` lists each tool call, in order, with the tool id and `ok`. `script` is the path of the saved script, and `files` lists each derived file. A nested result MUST NOT reach the model apart from what the script prints or returns.

#### Scenario: The value reaches the next request

- **GIVEN** a model that calls `run_script` with a script that returns the `totalFound` of a `pubmed` call, which is 3
- **WHEN** the loop sends the next request
- **THEN** the request holds the result with `"value":3`
- **AND** the recorded call of `run_script` holds `calls` with `pubmed` and `ok: true`

### Requirement: A failed script gives an ok result

A script that fails MUST give an ok result with `ok: false` and no `value`. Its `error` MUST give the kind and the message of the failure. Thus the model reads the output and the calls before the failure.

#### Scenario: An uncaught error ends the script

- **WHEN** a script throws `new Error("no answer")`
- **THEN** the result is `ok: false`, and its error holds `no answer`

### Requirement: The printed output of a script is bounded

When the printed text of a script is longer than 24,000 characters, `output` MUST keep at most its first and its last 12,000 characters, each cut at a space. A line between the two MUST give the count of the characters that it cut. The bound applies to `output` only.

#### Scenario: A long output keeps its head and its tail

- **WHEN** a script prints 30,000 characters
- **THEN** `output` holds at most the first and the last 12,000 characters, and a line between them gives the count of the characters that it cut

### Requirement: A script runs in an isolated VM with a deadline and a heap limit

A script MUST run in a QuickJS VM in a child process of the host, with no files, no network, no timers, and no modules. Its only capabilities are the calls of its script tools and of `describe`, thus a file tool is its only way to a file. One script MUST end at 180 seconds. The heap of the VM MUST stop at 256 MiB. Under Node, the process of the VM MUST have a V8 heap limit that holds under a host that sets a heap flag (`host-memory-bounds`). The process MUST hold a script slot of the process while it runs, and the slot MUST be free when the host cancels the script. A script past the heap of its VM MUST fail alone: its failure MUST count as an exhausted heap, its script slot MUST be free, and the next script MUST run. A cancel of the `run_script` call MUST reach the signal of each nested call.

#### Scenario: A script past its deadline

- **WHEN** a script runs for more than 180 seconds
- **THEN** the script ends, and the result is `ok: false` with an error of the kind `timeout`

#### Scenario: A script past the heap of its VM

- **WHEN** a script allocates more than 256 MiB in its VM
- **THEN** the script fails with an error that names an exhausted heap
- **AND** the host continues, the script slot is free, and the next script gives its result

#### Scenario: A cancel of a script that runs

- **GIVEN** a script that runs
- **WHEN** the host cancels the `run_script` call
- **THEN** the script slot is free, and the next script gives its result

#### Scenario: A script waits for a slot

- **GIVEN** scripts that hold each script slot of the process
- **WHEN** a turn calls `run_script`
- **THEN** the script starts when a slot is free, and its result is the result of the script

### Requirement: A script is one durable step

Inside a workflow, a `run_script` call MUST be one durable step of the loop, the same as each other tool that starts no workflow. A nested call MUST NOT be a step of its own. A replay MUST give the result of the script from its checkpoint, and it MUST NOT run a nested call again. A step that did not complete runs the whole script again on recovery.

An agent MUST be able to refuse a script before it starts. `run_script` MUST ask the agent after it saved the script and before the VM starts. When the agent refuses, the script MUST NOT run, no nested call starts, and the call gives the error of the agent.

#### Scenario: A replay runs no lookup again

- **GIVEN** a chat turn whose loop completed a `run_script` call that called `pubmed`, and then stopped
- **WHEN** the turn recovers
- **THEN** the `run_script` call gives its result from its checkpoint, and `pubmed` does not run

#### Scenario: An agent that refuses a second run

- **GIVEN** an agent that refuses a script whose earlier run did not end
- **WHEN** the call of the script runs again on recovery
- **THEN** no nested call starts, and the agent reads the error

### Requirement: The conversation agent calls its lookups from a script

`createConversationAgent` MUST give each lookup, and `read_table`, `read_pdf`, `list_archive`, `write_derived`, and `render_chart`, as script tools, and it MUST NOT declare one as a tool of the agent. A lookup is a read-only API call, for example an identifier, the literature, a compound, or a target.

#### Scenario: The lookups are script tools only

- **WHEN** the conversation agent is built
- **THEN** its script tools include `read_table`, `list_archive`, `write_derived`, `render_chart`, `search_gene`, `pubmed`, `resolve_citation`, `chembl`, and `web_fetch`
- **AND** its tools include none of its script tools
- **AND** no script tool has an approval hook or starts a workflow

#### Scenario: Citation verification follows PubMed

- **WHEN** the conversation agent is built
- **THEN** `resolve_citation` comes directly after `pubmed` in its script tools

### Requirement: A script reads a table through read_table

`read_table` MUST read one table through the guarded read of the workspace, thus a path outside the read view and a symbolic link are refused. A `/project/...` path MUST read a file of the project. It MUST read CSV, TSV, a JSON array of flat objects, and parquet, up to 16 MiB. It MUST read a parquet file whose pages are uncompressed or use snappy, gzip, brotli, or zstd, and the refusal of another parquet file MUST name the compressions. A page that declares more than 64 MiB MUST NOT decode. A `.txt` or `.tab` file MUST read as TSV, because public data portals such as GEO publish their count tables under those names, and so MUST a `.maf` file. The lines that start with `#` above a text table MUST NOT be a part of it. But when such lines stand right above the first line with no `#` and have as many cells as that line, the first of them MUST be the header, and the others rows. It MUST give each row as an object keyed by column. A plain decimal number MUST read as a number, and a cell with a leading zero MUST stay text. A larger table and a format with no parser MUST be an error that names an analysis run.

`read_table` MUST take `columns`, `offset`, and `limit`. It MUST give only the named columns and only the rows from `offset`, up to `limit` rows. `rowCount` MUST give the rows of the read, and `totalRows` the rows of the whole table. A parquet read MUST decode only the named columns and rows. A read whose cells pass 500,000 MUST give the first rows of its range that fit the budget, and its `note` MUST name the cut, the offset of the next row, the columns of the read, and the ways to read less. The call of the read in the result of `run_script` MUST carry the note. A parquet read MUST decode only the rows that fit.

#### Scenario: A table with a numeric column and an identifier

- **GIVEN** a CSV with the rows `TP53,0.001,007` and `FLT3,0.2,12` under the header `gene,padj,id`
- **WHEN** a script reads it
- **THEN** the rows are `{ gene: "TP53", padj: 0.001, id: "007" }` and `{ gene: "FLT3", padj: 0.2, id: 12 }`

#### Scenario: A GEO count table reads as TSV

- **GIVEN** a tab-delimited file named `GSE1_RawCountsTable.txt.gz`
- **WHEN** a script reads it with `read_table`
- **THEN** the rows are keyed by the columns of its header

#### Scenario: A table over the cap

- **WHEN** a script reads a CSV of more than 16 MiB
- **THEN** the call throws an Error that names the cap and an analysis run

#### Scenario: A wide parquet table over the cell budget

- **GIVEN** a parquet file of 50,000 rows and 77 columns
- **WHEN** a script reads it with no `columns`
- **THEN** the call gives the first 6,493 rows, `rowCount` 6,493, and `totalRows` 50,000
- **AND** its `note` names the budget, the offset 6,493 of the next row, the columns, `columns`, `offset` with `limit`, and `grep`
- **AND** no page past the rows that fit is decoded

#### Scenario: The same table with columns

- **GIVEN** the same parquet file
- **WHEN** a script reads it with `columns: ["layer", "feature", "signature_class"]`
- **THEN** the rows hold those three columns only, and `rowCount` and `totalRows` are 50,000

#### Scenario: A page of rows

- **WHEN** a script reads a CSV of 1,000 rows with `offset: 100` and `limit: 50`
- **THEN** the rows are the rows 101 to 150 of the table, `rowCount` is 50, and `totalRows` is 1,000

#### Scenario: A parquet table with zstd pages

- **GIVEN** a parquet file that a different tool wrote with zstd pages
- **WHEN** a script reads it with `read_table`
- **THEN** the call gives its rows

#### Scenario: A parquet table with another compression

- **GIVEN** a parquet file with LZ4 pages
- **WHEN** a script reads it with `read_table`
- **THEN** the call is an error that names the compressions that `read_table` reads

#### Scenario: A parquet page over the page limit

- **GIVEN** a parquet file of a few KiB with a page that declares 80 MiB
- **WHEN** a script reads it with `read_table`
- **THEN** the call is an error that names the limit of 64 MiB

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

### Requirement: render_chart writes an SVG file for a document

`render_chart` MUST render an ECharts option, to an SVG file at a journal column width. It MUST refuse a chart of more than 10,000 points.

#### Scenario: A bar chart at the double column

- **WHEN** a script renders a bar chart as `bars`
- **THEN** `derived/bars.svg` holds an SVG with the width `183mm`

### Requirement: A script reads a PDF with no sandbox

`read_pdf` MUST give the text of the asked pages of a PDF of the workspace, and the page count of the document, through the read path of the workspace. One call MUST read at most 50 pages, and a file over 64 MiB MUST be refused. It MUST run in the process of the host, with no container.

#### Scenario: Pages of a long PDF

- **WHEN** a script reads pages 2 to 3 of a PDF of three pages
- **THEN** the result holds the text of pages 2 and 3, and the page count 3

### Requirement: Each agent that reads the workspace reads a PDF

The conversation agent, the report agent, each sandbox step agent, and the data profiler MUST hold `read_pdf` as a script tool. A paper of an analysis is a PDF, and each of these agents can need it.

#### Scenario: A step agent reads a paper

- **GIVEN** a sandbox step agent of any type
- **WHEN** its tools are resolved
- **THEN** its script tools hold `read_pdf`

### Requirement: A session keeps each script

With a scratch directory, `run_script` MUST save the code of each script before it runs, at `scripts/{invocationId}.js` under the scratch directory of the session. A failed script MUST stay saved. The scratch directory of a conversation is `conversation-sessions/{threadId}/`. A scope with no thread MUST save no script.

#### Scenario: A script is saved before it runs

- **WHEN** a conversation runs a script in the call `toolu_1`
- **THEN** `conversation-sessions/{threadId}/scripts/toolu_1.js` holds the code, and the result names that path as `script`

### Requirement: The files of a script reach provenance

Each file tool MUST give the files that it read or wrote, with the hash of the exact bytes, as the call record of its nested call. A read MUST also have the version and the size of the file. The hash of a read of a file of the project MUST be `version:` with the version of the read bytes, as a download and a step name the file. `run_script` MUST collect these records into its own call record. Its fold MUST emit one `run-script` session event with the saved script, the reads, the writes, the tools, and `ok`. A script that read and wrote no file MUST emit nothing. The fold of `run_script` MUST also give the record of each nested call to the fold of its tool, in the order of the calls.

A nested call can meet an outage of the host (`HostOutage`). Then `run_script` MUST fail with the outage, also when the script catches the error of the call. Before that, it MUST give its file card and its call record for the calls that completed, with `ok: false`. A part or a card that does not reach the stream MUST NOT replace the outage. The error that the script catches MUST NOT hold the reason of the host.

#### Scenario: A derived file chains to the table that it came from

- **WHEN** a script reads `runs/r1/s1/output/de.csv` and writes `top.csv`, and the call record folds
- **THEN** the provenance of the embedder receives one `run-script` event with the script, the read of `de.csv`, and the write of `top.csv`

#### Scenario: A script reads a file of the project
- **GIVEN** the file `/project/src1/raw/counts.csv` with the version `v7`
- **WHEN** a script reads it
- **THEN** the call record names the read by its `/project/...` path with the hash `version:v7`

#### Scenario: A script meets an outage after a write

- **GIVEN** a script that writes `top.csv`, and then calls a tool that throws `HostOutage`
- **WHEN** the script ends
- **THEN** the card names `top.csv`, and the embedder receives one `run-script` event with the write and `ok: false`
- **AND** the work pauses with the cause `outage`

### Requirement: A nested call shows while the script runs

Each nested call MUST emit `tool-started` and `tool-finished` frames, with the detail of the nested tool. The source of the frames MUST be one level below the `run_script` call: the agent id `run_script`, the call path of the caller with `run_script` appended, and the invocation id of the `run_script` call. Thus a surface puts each nested call on the activity line of the `run_script` call. A `run_script` call of the root agent MUST also emit the `data-subagent-activity` part of its nested calls.

While the script runs, `run_script` MUST emit transient copies of that part, at most one each 500 ms. A change inside an interval MUST go at the end of the interval, thus a long nested call shows before it ends. The part at the end of the call MUST NOT be transient, and it is the part that a stored display keeps. Inside a tool step, the chat stream MUST write a data part with `transient: true` as progress, which the step does not checkpoint.

#### Scenario: A table read shows under the script

- **WHEN** a script reads `runs/r1/s1/output/de.csv` in the call `toolu_1`
- **THEN** the turn receives a `tool-started` frame of `read_table` with the detail of the path and the invocation id `toolu_1`, and a `tool-finished` frame with the detail `3 rows`

#### Scenario: A long nested call shows live

- **WHEN** a script calls a quick lookup and then a lookup that takes 800 ms
- **THEN** the turn receives a transient activity part with the quick lookup, and a second transient part with both lookups before the slow lookup ends
- **AND** the call ends with one activity part that is not transient

### Requirement: The derived files of a script show in one card

When a script derives a file, `run_script` MUST emit one `data-file-reference` card with each derived file and the saved script. The title of the card MUST be the description of the call when it has one.

#### Scenario: One card for the files and the script

- **WHEN** a script with the description "Significant genes" writes `top.csv`
- **THEN** the turn receives one file card with the title "Significant genes", `top.csv`, and the saved script

### Requirement: run_script names its call

The input of `run_script` MUST carry a one-line `description` that is not empty. The harness MUST store the description as the title in the file note of the script and of each file that the script wrote. The title MUST have the redaction of secrets that the detail of a call has. A file whose bytes the session held already MUST keep its note. A failed store MUST NOT change the result of the script. The detail of the call MUST be the description. The detail of the result MUST be the description and the tools that the script called.

#### Scenario: The description names the call

- **WHEN** the agent runs a script with the description "Significant genes" that reads one table
- **THEN** the detail of the call is "Significant genes", and the detail of the result is "Significant genes (read_table)"

#### Scenario: The description names the files

- **WHEN** a script with the description "Top genes by padj" writes `top.csv`
- **THEN** the file notes of the script and of `top.csv` have the title "Top genes by padj"

### Requirement: run_script shows its code, its output, and its value

`run_script` MUST declare a view of the kinds of `tool-call-values`, thus a host can show a script as code and its result as named parts:

- The input is the `code` leaf of the script, with the language `javascript`. The description of the script is the detail of the call, thus the input does not hold it again.
- The result of a script that succeeded is a `fields` value. Its first field is `output`, a `text` leaf of the printed output. Its second field is `value`, a `json` leaf of the returned value. Each field is absent when the script printed or returned nothing, and a script with neither gives no result.
- The result of a failed script is a `fields` value: `error`, a `text` leaf of the kind and the message of the failure, then `output` when the script printed something. A failed script is an ok outcome of the call, thus its failure shows in the result.
- The view declares `error`, thus a call with the outcome `error` shows its error text.

The view MUST NOT hold again what other parts carry: the nested calls are in the `data-subagent-activity` part of the call, and the saved script and the derived files are in its `data-file-reference` card. The printed output gets its own bound first, then the cap of each leaf.

#### Scenario: A script shows its code

- **GIVEN** a root call of `run_script` with the code `return 1 + 1`
- **WHEN** the loop emits the `tool-started` of the call
- **THEN** its `input` has the kind `code`, the language `javascript`, and the text `return 1 + 1`

#### Scenario: A script shows its output and its value

- **GIVEN** a root call of `run_script` whose script prints `hello` and returns `{ "n": 2 }`
- **WHEN** the loop emits the `tool-finished` of the call
- **THEN** its `result` is a `fields` value with `output`, the text `hello`, then `value`, the JSON text `{"n":2}`

#### Scenario: A failed script shows its failure first

- **GIVEN** a root call of `run_script` whose script prints `start` and then throws `Error: boom`
- **WHEN** the loop emits the `tool-finished` of the call
- **THEN** the outcome is `ok`, and its `result` is a `fields` value with `error`, which holds `boom`, then `output`, which holds `start`

#### Scenario: The nested calls are not in the value

- **GIVEN** a root call of `run_script` whose script calls a script tool
- **WHEN** the loop emits the `tool-finished` of the call
- **THEN** its `result` names no nested call, and the `data-subagent-activity` part of the call holds the nested call

### Requirement: The metrics of the scripts show when a script outgrows the VM

`run_script` MUST count each script by its failure: none, a script error, an exhausted heap, a timeout, an abort, or a fault of the VM. `read_table` MUST count each refused read and each cut read by its reason, and it MUST record the bytes of each read, in buckets from 1 KiB to 64 MiB. A read cut at the cell budget MUST count with the reason `over_budget`, a decode that ran out of memory MUST count with the reason `out_of_memory`, and an answer past its size limit MUST count with the reason `answer_too_large`. A replay MUST count nothing, because it runs no body.

#### Scenario: A table over the cap counts

- **WHEN** a script reads a table of more than 16 MiB
- **THEN** the counter of refused reads grows by one with the reason `too_large`

#### Scenario: A read of some megabytes lands in a bucket

- **WHEN** a script reads a table of 3 MiB
- **THEN** the histogram counts it in the bucket up to 4 MiB, and not in the overflow bucket

#### Scenario: A read over the cell budget counts

- **WHEN** a script reads a table whose cells pass the budget
- **THEN** the read gives the rows that fit, and the counter grows by one with the reason `over_budget`

### Requirement: A script reads a file inside a compressed file

`list_archive` MUST give each regular file inside a zip, a tar, a gzip-compressed tar, or a gzip-compressed file of the workspace, with its decompressed size. `read_table` and `read_pdf` MUST take an optional `entry`, the name of one file inside a compressed file, and read it as the file that the call names. A gzip-compressed file MUST read with no entry, as its one file. The read record MUST name the compressed file and the hash of its bytes.

#### Scenario: A table inside a zip

- **GIVEN** a zip that holds `GSE1/counts.csv`
- **WHEN** a script calls `list_archive` and then `read_table` with the entry `GSE1/counts.csv`
- **THEN** the list names `GSE1/counts.csv` with its size, and the rows are the rows of the table
- **AND** the read record names the zip and the hash of the zip

#### Scenario: A gzip-compressed table

- **WHEN** a script reads `counts.csv.gz` with no entry
- **THEN** the rows are the rows of the decompressed table

#### Scenario: A compressed file with no entry

- **WHEN** a script reads a zip with `read_table` and no entry
- **THEN** the call throws an Error that names `list_archive`

### Requirement: A read inside a compressed file is capped

Each read of a compressed file MUST be capped: the compressed file at 64 MiB, the decompressed stream of a gzip-compressed tar at 64 MiB, and the entry at the cap of its reader. A zip MUST refuse an entry whose indexed size passes the cap before it decompresses the entry, and it MUST hold the cap on the decompressed bytes too.

#### Scenario: An entry over the cap

- **WHEN** a script reads an entry of a zip whose decompressed size passes 16 MiB
- **THEN** the call throws an Error that names the cap, and the entry does not decompress

### Requirement: The catalog shows the real shape of a permissive input

The catalog of `run_script` and `describe` MUST drop each empty member of a union of an input schema. A tool can union its real shape with the empty schema to keep its parse permissive, and the type of such a union is `unknown`. The tool MUST still parse each input with its own schema.

#### Scenario: The block of add_block

- **WHEN** the catalog of the report agent is built
- **THEN** the signature of `add_block` shows the block grammar, and not `block: unknown`

### Requirement: A nested call obeys the order of its run

`run_script` MUST be concurrent. A nested call of a script tool that does not declare `concurrent: true` MUST run under the call lock of the context of the `run_script` call. Thus a nested call that is not concurrent runs alone among the calls of the series. A nested call of a concurrent tool does not wait.

#### Scenario: A script calls a tool that is not concurrent in parallel

- **WHEN** a script calls a tool that is not concurrent two times in one `Promise.all`
- **THEN** the second call starts after the first call ends

#### Scenario: A script calls concurrent tools in parallel

- **WHEN** a script calls a concurrent tool two times in one `Promise.all`
- **THEN** the two calls run at the same time

### Requirement: A failure of the host at a nested call ends the script

When a nested call meets an outage of the host or a refused credential (`HostOutage` or `CredentialRefused`, also as the cause of its error), `run_script` MUST throw that failure, also when the script catches the error of the call. Thus the work pauses, as it does after a direct call of the tool. A refused credential MUST keep the file card and the call record of the script too, as an outage does, and the error that the script catches MUST NOT hold the reason of the host.

#### Scenario: A file read in a script meets an outage

- **GIVEN** a script that calls `read_file` and catches each error
- **WHEN** the file store of the host fails with `HostOutage` as the cause
- **THEN** the work pauses with the cause `outage`, and the script gives no result

#### Scenario: The host refuses the credential of a nested call

- **GIVEN** a script that catches the error of a call whose tool throws `CredentialRefused`
- **WHEN** the script ends
- **THEN** `run_script` throws the refusal, and the work pauses with the cause `credential`

### Requirement: A script measures the rows of a file through measure_rows

When the host gives `askDataReader`, the conversation agent MUST have the script tool `measure_rows`. Without it, the agent MUST have no such tool. The tool MUST take a path, a table of the file, a column that splits the answer into groups, genes and columns of values, and the conditions of a view. The file is one of cells, where each cell is one row, or one with a table: Parquet, CSV, TSV, a workbook, a data frame of R, GMT gene sets, BIOM 1.0 JSON, or a FASTQ summary. The folder of a 10x matrix is one file of cells: the data reader gets its matrix, its barcodes, and its features, in this order, and the version of the answer changes with each of them. For each group it MUST give the count of the rows that pass, and for each gene and column the count of the rows with a number, the mean, and the share above 0. An answer in one part MUST also give the smallest number, the median, and the largest one. The answer MUST name the file and its version. The answer MUST give `exact: true` for a complete source and `exact: false` for a truncated FASTQ sample. For either FASTQ case it MUST also give `readSample` from the reader facts.

#### Scenario: A gene by cell type
- **GIVEN** a file whose answer has two parts
- **WHEN** a script asks for `GNLY` by the cell type
- **THEN** each group has the count, the mean, and the share of both parts together, the largest group first
- **AND** the call record names the read by its path with the hash `version:` and the version of the file

#### Scenario: Only a path
- **WHEN** a script gives a path and no question
- **THEN** the answer has the columns with their kinds, the maps, and the count of the cells

#### Scenario: The matrix folder of 10x
- **WHEN** a script gives the folder of a 10x matrix
- **THEN** the answer names the folder, and the call record names each of the three files

#### Scenario: Another folder
- **WHEN** a script gives a Zarr store, or a folder with a part of a 10x matrix
- **THEN** the call fails before a read, and the error says that the path is a folder

#### Scenario: The circled cells
- **GIVEN** a view with a selected shape that is a saved region
- **WHEN** a script gives the shape as a condition
- **THEN** the data reader gets the map and the shape, and no mark of the saved region

#### Scenario: A gate on two columns
- **WHEN** a script gives a box or a free shape on two columns or genes, with no map
- **THEN** the data reader gets it as it is, and an error names each absent one of the two

#### Scenario: A condition that has no answer
- **WHEN** a script gives a condition of single rows
- **THEN** the call fails before a read, and no answer comes without the condition

#### Scenario: A name that the file does not have
- **WHEN** a script asks for `gnly`, and the file has `GNLY`
- **THEN** the error names `gnly` and `GNLY`, and an absent column or map gives the ones of the file

#### Scenario: A name that reads as an instruction
- **WHEN** a column of the file has a name with a line break and 500 characters
- **THEN** an error gives the name as one quoted text of at most 80 characters

#### Scenario: Significant genes by contrast
- **GIVEN** a table of results with the columns `contrast`, `lfc`, and `padj`
- **WHEN** a script asks for `lfc` by `contrast` with `padj` below 0.05
- **THEN** each contrast has its count of rows and the mean, the median, and the ends of `lfc`

#### Scenario: A file with more than one table
- **WHEN** a script names no table of a workbook with two sheets
- **THEN** the error names the two sheets
- **AND** the same question with one of them as `table` gives its answer

#### Scenario: A column that a table does not have
- **WHEN** a script names a column that the table does not have, or one whose name two columns have
- **THEN** the error names it, and the reader gets no question about rows

#### Scenario: A file with no rows
- **WHEN** the file is an image
- **THEN** the error says that the file has no cells and no table

#### Scenario: A host with no data reader
- **WHEN** the host gives no `askDataReader`
- **THEN** the script tools of the conversation agent do not include `measure_rows`

#### Scenario: Counts of a truncated FASTQ sample
- **WHEN** a script measures a FASTQ summary based on a truncated sample
- **THEN** the answer gives the summary table counts with `exact: false` and the read sample count and truncation flag

### Requirement: An answer about rows is whole or an error

`measure_rows` MUST add all parts of an answer. When a part fails, the call MUST fail, and it MUST NOT give the sum of the other parts. All parts MUST be of one version of the file. When the file changes during the read, the tool MUST ask the whole question again one time.

#### Scenario: A part that fails
- **WHEN** the second part of an answer gives `too_large`
- **THEN** the call fails with this reason

#### Scenario: Parts that do not fit
- **WHEN** a part names another count of parts than the first one, or more than 16
- **THEN** the call fails, and no sum comes back

#### Scenario: A broken answer about rows
- **WHEN** a list in an answer has 200,000 entries of a wrong form
- **THEN** the call fails at the first wrong entry

#### Scenario: A file that changes
- **WHEN** the file gets the version `v2` between two parts
- **THEN** the answer is the one of all parts of `v2`, and it names `v2`

### Requirement: The agents leave the data reader to the persons

All agents of one host process together MUST have at most two reads of the data reader at the same time. The tool MUST ask a busy reader again for at most one minute, and then the error MUST say that a new try can work.

#### Scenario: A reader that starts
- **WHEN** the reader is busy for the first two questions
- **THEN** the script gets the answer
- **AND** a reader that stays busy gives an error that is worth a new try

### Requirement: The read view decides before the data reader

The tool MUST decide each path through the read view of the session before it asks the host. The host MUST get each file of the question that the tool found, with its root, the path below it, and its version: the file, and then its index, the slices of its series, or its mask. The host MUST decide the right of the person again at each question.

#### Scenario: A file that the person cannot read
- **WHEN** a script names a file of a drive that is not in the view
- **THEN** the call fails, and the host gets no question
- **AND** a host that refuses the file at the question gives the same error

### Requirement: A script measures a signal through measure_signal

When the host gives `askDataReader`, the conversation agent MUST have the script tool `measure_signal`. Without it, the agent MUST have no such tool. For a run of a mass spectrometer, the tool MUST take ions as an m/z with a range in ppm, a level, a precursor, a part of the time in minutes, and a count of windows. For a contact map, it MUST take pairs of places and the size of a bin. The answer MUST name the file, its version, that it is exact, and the range or the whole bins that it took.

#### Scenario: An ion over the run
- **WHEN** a script asks for an m/z with 50 ppm
- **THEN** the answer has the range of m/z, the minute of the highest scan, the area, and the mean in each window

#### Scenario: An ion with no signal
- **WHEN** no scan has a peak in the range
- **THEN** the answer names the nearest high peak and how many ppm away it is

#### Scenario: No scan
- **WHEN** no scan is of the asked level, time, and precursor
- **THEN** the answer says how many scans the level has

#### Scenario: The contacts between two places
- **WHEN** a script asks for `chrIV:1-500,000` and `IV:1-500,000`
- **THEN** both are the same place, and the answer has the contacts in the whole bins

#### Scenario: The size of the bins
- **WHEN** a script names no size, and the smallest bins of the file are too many for the places
- **THEN** the tool takes the smallest size that fits, and the answer names it
- **AND** a size that the file does not have gives an error with the sizes of the file

#### Scenario: Places with no contact
- **WHEN** the file has no contact between two places
- **THEN** the answer says that such a part can be one that nobody can sequence

#### Scenario: A question of the other kind
- **WHEN** a script asks for ions in a contact map
- **THEN** the call fails, and the error says what the file has

### Requirement: A script measures places of a genome through measure_genome

When the host gives `askDataReader`, the conversation agent MUST have the script tool `measure_genome`. Without it, the agent MUST have no such tool. The tool MUST take a BAM or a VCF file and places as `chr17:7,661,779-7,687,550`. It MUST find the index beside the file. `chr17` and `17` MUST be the same sequence. The answer MUST name the assembly of the file from the length of its chromosome 1, or say that it is unknown.

#### Scenario: An exon
- **WHEN** a script asks for an exon in a BAM file
- **THEN** the answer has the depth, the share of the bases with enough reads, and the parts with fewer
- **AND** the call record names the file and its index with their versions

#### Scenario: A place with no read
- **WHEN** no read is at a place
- **THEN** the answer says so, and that the sequencing can leave the place out or that the place is of another assembly than the one of the file

#### Scenario: The variants at a gene
- **WHEN** a script asks for a gene in a VCF file, and at most 2 variants
- **THEN** the counts are whole, the answer lists 2, and it says that the list is not whole

#### Scenario: A place with no variant
- **WHEN** the file lists no variant at a place
- **THEN** the answer says that this does not show that somebody sequenced the place

#### Scenario: A place of another assembly
- **WHEN** a place ends after the end of its sequence
- **THEN** the call fails, and the error names the length and the other assembly as a cause

#### Scenario: A file with no lengths
- **WHEN** a VCF names its sequence `17` and gives no length, and a script asks for `chr17:1-10`
- **THEN** the question goes to the sequence `17`

#### Scenario: A file with no index
- **WHEN** a file has no index beside it, and the reader finds it too large
- **THEN** the error names the index that is missing

### Requirement: A script measures a part of a scan through measure_volume

When the host gives `askDataReader`, the conversation agent MUST have the script tool `measure_volume`. Without it, the agent MUST have no such tool. The tool MUST take a NIfTI file or the folder of a DICOM series, and a mask file or the shape of a drawn region. It MUST find no lesion itself. The answer MUST name the scan and the mask with their versions, the volume in mm³, and the unit of the brightness, or say that the file has none.

#### Scenario: A lesion with a mask
- **WHEN** a script gives the folder of a series and a mask
- **THEN** the reader gets each slice and then the mask, and the answer has the size and the brightness of each label

#### Scenario: The version of a series
- **WHEN** one slice of the series gets another version
- **THEN** the version in the answer is another one

#### Scenario: A drawn region
- **WHEN** a script gives the place of a region from `read_file_regions`
- **THEN** the reader gets the plane, the corners, and the last slice, and no mark of the saved region

#### Scenario: Nothing in the mask
- **WHEN** the mask marks no voxel, or lies beside the scan
- **THEN** the answer says which of the two it is, and gives no size of 0 with no reason

#### Scenario: One slice of a series
- **WHEN** a script gives the path of one slice, and the folder has more of them
- **THEN** the call fails, and the error names the folder

#### Scenario: A slice in a large folder
- **WHEN** the other slices are not in the first page of the folder
- **THEN** the tool still names the folder in place of an answer

#### Scenario: Too many slices
- **WHEN** the folder has more slices than one grant can name
- **THEN** the call fails before a read

### Requirement: A question to the data reader ends in time

A call of a script tool over the data reader SHALL end 110 seconds after its start, with all its waits and reads. The error then SHALL say that a smaller question or an analysis run helps.

#### Scenario: A reader that takes too long
- **WHEN** the data reader does not answer, or the call waits for its place
- **THEN** the call ends with an error at its limit

### Requirement: A script measures an image through measure_image

When the host gives `askDataReader`, the conversation agent MUST have the script tool `measure_image`. Without it, the agent MUST have no such tool. The tool MUST take the image, the plane, the time, and the region of an open view. The tool and `measure_rows` together MUST obey the limit of two reads at the same time. When a part fails, the call MUST fail, and it MUST NOT give the sum of the others.

#### Scenario: The facts of an image
- **WHEN** a script asks with only a path
- **THEN** the answer has the images, the channels, and the size of a pixel, and no other read runs

#### Scenario: The brightness of a region
- **GIVEN** an answer with two parts
- **WHEN** a script asks for a channel in the region of a view
- **THEN** the mean, the smallest, and the largest number are the ones of both parts
- **AND** the call record names the read by its path with the hash `version:` and the version of the file

#### Scenario: A region that is too large
- **WHEN** the first answer names more than 64 parts
- **THEN** the call fails after this one part, and the error asks for a smaller region

#### Scenario: Too many objects
- **WHEN** the objects of the parts have more than 1,000,000 numbers together
- **THEN** the call fails with no read of the parts that wait, and the error asks for a smaller region

### Requirement: An answer about an image names its choices

The answer of `measure_image` MUST name the file, its version, the image, and the method with its version. A share of positive objects MUST come with its limit, with who set the limit, and with the range of the share between a limit 20 % lower and one 20 % higher. When no object is found, the estimated count MUST be null and never 0, and the answer MUST say why. The share MUST be a text with its range, thus an agent cannot take the share without the range. The range MUST be the first number of the text.

Each number of the brightness MUST have its statistic in its name or in its text. The text of the brightness of a stain in the objects MUST start with the share of the objects above a limit of the tool. After it MUST come the median of the objects above the limit and the median of the others. It MUST NOT hold a median over all objects, because this median is 0 for a stain in fewer than half of the objects, and it reads as no stain. The channel of the objects and a channel with no name MUST have no limit, and only the median over all objects.

A channel with no name in the file MUST have the name null. A search for objects or a share on such a channel MUST fail until the call gives its stain, and the error MUST tell the agent to ask the person.

#### Scenario: The share of positive cells
- **WHEN** a script asks which share of the objects is above 100 around them
- **THEN** the answer has this share, the limit 100 from the caller, and the range between the shares for 120 and 80

#### Scenario: A limit of the tool
- **WHEN** a script gives no limit
- **THEN** the tool takes one, and the answer says that it is from the tool

#### Scenario: A stain in some of the objects
- **GIVEN** 95 objects, and 22 of them are bright in a channel that is 0 in the others
- **WHEN** a script asks for the objects and this channel
- **THEN** the text says first which share of the 95 objects is above the limit, and that these are 22, and then the median of these 22 and of the others

#### Scenario: Nothing is found
- **WHEN** the reader finds no object in the range, and 40 narrower ones
- **THEN** the count is null, and the answer says that 40 are narrower

#### Scenario: A channel with no name
- **WHEN** the file has no name for its third channel, and a script asks for the objects in it
- **THEN** the call fails before a measure, and the error says to ask the person
- **AND** the same call with the stain that the person gave has the objects

#### Scenario: Objects that are all the same
- **WHEN** a script gives no limit, and each object has the same number
- **THEN** there is no share, and the answer says why

#### Scenario: No size of a pixel
- **WHEN** the file gives no size of a pixel, and the script gives a width in micrometers
- **THEN** the call fails, and the error asks for the size or for a width in pixels

#### Scenario: Stained tissue
- **WHEN** the image has colors
- **THEN** the call fails before a measure, and the error says why

### Requirement: A shape with many outlines gets no answer

One question to the data reader takes one outline. `measure_rows` and `measure_image` MUST refuse a shape with more outlines before they ask the data reader. The error MUST give the count of the outlines, and how to ask for each one. When the outlines need more conditions than one question can hold, the error MUST send the agent to an analysis run. The tools MUST NOT answer for some of the outlines.

#### Scenario: A shape with many outlines
- **WHEN** a script gives a shape with two outlines to `measure_rows` or to `measure_image`
- **THEN** the call fails, the error names the two outlines, and the data reader gets no read

### Requirement: A script waits for the file writes that it started

A script MUST NOT have a result before each call of a tool that writes files, which the script started, has ended. A derived file and a chart are files too. This is also true for a call that the script did not wait for, and for a script that failed or that a stop cut. After the script has a result, nothing runs such a write again.

#### Scenario: A write with no wait

- **WHEN** a script starts a `write_file` call, does not wait for it, and returns
- **THEN** the result of the script comes after the end of the write

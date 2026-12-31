# report-session-agent Specification

## Purpose

Define the Report Builder agent and its report-session runtime. The agent is the
one interactive owner of a report thread, and it composes a grounded block
document in conversation with the user. It reads the analysis, and it cannot run
or change one.

The per-session state is the in-progress document and the pinned snapshot. It
lives in one durable row for each thread, behind the singleton definition. Thus
one assembled agent serves every report thread, across restarts and replicas.

The old templating agent keeps its own id and its own file until its removal.
The two agents never share a registration point, and the session directory stays
off the namespaces of the old path.

## Requirements

### Requirement: The agent definition and its identity
The Report Builder agent MUST be one `AgentDefinition` with the id `report-session`, distinct from the id of the old templating agent. The system prompt MUST compose through `composeSystemPrompt` with the identity part and the conversational part. The definition MUST carry no per-session value, thus the prompt prefix stays constant across threads.

#### Scenario: The definition is a singleton with a stable prompt
- **WHEN** the assembly builds the agent and two threads resolve it
- **THEN** both threads get the identical definition, and the system prompt is byte-identical

#### Scenario: The two report agents stay distinct
- **WHEN** the old templating agent and this agent are both registered at boot
- **THEN** the two ids differ, and no registration point holds both under one id

### Requirement: The thread-keyed session runtime
The session runtime MUST bind the per-session state to the thread, behind the singleton definition. A session tool MUST read the thread id from `scope.threadId` at call time. A call whose scope carries no thread id MUST refuse as typed data in the ok channel. Two threads MUST never share a draft or a snapshot.

#### Scenario: Two threads hold two drafts
- **WHEN** two report threads each add a block through the same assembled agent
- **THEN** each thread's outline holds only its own block

#### Scenario: A scope without a thread id refuses
- **WHEN** a session tool runs with a scope that carries no `threadId`
- **THEN** the tool returns typed data that names the missing thread id, and it does not throw

### Requirement: The snapshot pins at session start
The runtime MUST give an idempotent operation that makes sure that the session state of a thread exists. The first run of the operation MUST pin the snapshot with `pinReportSnapshot`, and it MUST write the row. The operation MUST take the session of its caller, because the host reads for a session. A session of another analysis than the thread MUST be a permanent failure, with no pin and no row, also when the row exists. The pin MUST carry the citation evidence of the analysis beside the artifact map, through the port of the host. The write MUST make the row of the analysis in the same transaction when the analysis has none, with the operation that the write of a plan uses. Every later call MUST read the stored snapshot, and it MUST NOT pin again. A pin failure MUST return as typed data, and a later call can pin again, because no row was written.

The spawn MUST run the operation directly after the seed of the child lands. The spawn mints one moment, and the two pins of that moment are the anchor of the transcript and the snapshot of the data. A pin at the first tool call of a later turn reads a different moment. A run can register an artifact between the two, and the session then cites an artifact that the anchor never held.

A failed pin at the spawn MUST NOT fail the spawn, and it MUST NOT remove the child. The operation is idempotent, thus a later call pins again. The failure MUST reach the injected logger.

The serving path of a report turn MUST run the operation at the start of the turn. Thus a session that the spawn could not pin still anchors before its first tool call.

#### Scenario: The spawn pins the snapshot

- **WHEN** the spawn makes a report child
- **THEN** the session state of the child holds the snapshot before the first turn runs

#### Scenario: The analysis has only a chat

- **GIVEN** an analysis with a conversation, no plan, and no run
- **WHEN** the conversation starts a report session
- **THEN** the session takes edits, opens again with its draft, and records a version

#### Scenario: An artifact of a later run is not a member

- **GIVEN** a spawned report child
- **WHEN** a run registers a new artifact, and the first turn of the child then runs
- **THEN** the stored snapshot holds no entry for that artifact

#### Scenario: A failed pin at the spawn keeps the child

- **WHEN** the pin fails at the spawn
- **THEN** the spawn gives the child, and the next call pins again

#### Scenario: A session of another analysis pins nothing

- **GIVEN** a report thread of the analysis `A` with no row
- **WHEN** a caller runs the operation with a session of the analysis `B`
- **THEN** it gets a failure that names `A`, and no row is written

#### Scenario: The first served turn pins before any tool call
- **WHEN** the first turn of a report thread starts
- **THEN** the row holds the snapshot before a tool of the roster runs

#### Scenario: The pin runs one time
- **WHEN** a thread makes two authoring calls
- **THEN** the artifact ledger query runs one time, and both calls read one snapshot

#### Scenario: The membership survives a restart
- **WHEN** the process restarts after the pin, and a new artifact lands in the ledger
- **THEN** the next call reads the stored snapshot, and the new artifact is not a member

#### Scenario: A pin failure does not poison the thread
- **WHEN** the first pin fails and the store recovers
- **THEN** the next call pins again, and the session continues

#### Scenario: The stored snapshot carries the citation evidence
- **WHEN** the spawn pins a session of an analysis whose run synthesis carries key references
- **THEN** the stored snapshot citation list holds the `pmid:` key of each reference

### Requirement: The session state is durable for each thread
The in-progress document and the pinned snapshot of a thread MUST live in one durable session-state row, keyed by the thread id. A landed operation MUST persist the document before it reports `applied: true`. A process restart and a replica change MUST NOT lose a landed operation. A purge of the analysis MUST remove the session-state rows of its threads.

#### Scenario: A restart keeps the document
- **WHEN** the process restarts after a thread composed three blocks
- **THEN** the next read on that thread gives the outline with the three blocks

#### Scenario: A second process sees the landed operation
- **WHEN** one process lands an add, and a different process serves the next turn
- **THEN** the outline of the next turn holds the added block

### Requirement: The value bridge
A pure module beside the renderer MUST map resolved values onto `RenderValues`: a scalar to a metric value, rows to a table, and a file echo to a figure source through a caller-supplied policy. The view build gives a policy that returns the data URL of the pinned bytes. The bridge MUST NOT read a file and MUST NOT resolve a reference itself.

#### Scenario: A file echo becomes a figure source
- **WHEN** the bridge maps a resolved file echo with a policy that builds a source string
- **THEN** the figure entry carries the policy result as its `src`

#### Scenario: A value type mismatch is a bridge refusal
- **WHEN** a table block's reference resolves to a scalar
- **THEN** the bridge returns typed data that names the block and the mismatch

### Requirement: The report turn reads the copied narrative, never the live memory

The turn assembly of a `report` thread MUST NOT add an entry of the analysis memory. The seed message in the child transcript carries the copy at the anchor, and that copy is the narrative record of the session. A live render sees state past the anchor, and that breaks the knowledge cap.

The assembly MUST read the thread type from the row that the turn preparation already loads. A `conversation` thread keeps the working-memory record (see the chat-turn capability).

#### Scenario: A report turn carries no live render

- **WHEN** a turn runs on a `report` thread
- **THEN** the turn adds no entry of the analysis memory, and the seed message stays the one narrative source

#### Scenario: A conversation turn keeps the live render

- **GIVEN** a `conversation` thread whose window holds no working-memory record
- **WHEN** a turn runs on that thread
- **THEN** the turn adds a working-memory record after the user message

### Requirement: The figure is the last choice
The prompt MUST state that a figure block is the last choice, for a picture that no table can carry. It MUST name the permitted uses: a microscopy image, a schematic, and a genome browser track. It MUST state that each other plot of a run is a chart block over the table that made it. It MUST refer to the block schema of `add_block` for the chart types and the presets. It MUST NOT keep a list of plots of its own.

The "Do NOT" list MUST name the run figure of such a plot as a fault. The figure block carries no reason field, thus the rule lives in the prompt and in the look checklist alone.

#### Scenario: The prompt carries the figure-last rule
- **WHEN** a reviewer reads the prompt module
- **THEN** the permitted figure uses and the reference to the block schema are present, and the "Do NOT" list names the run figure of a plot

#### Scenario: The prompt keeps no list of chart plots
- **WHEN** a reviewer reads the figure-last paragraph
- **THEN** the paragraph names no plot type, and the block schema stays the one list of the presets

### Requirement: The prompt teaches the preset, the statistics, and the track
The prompt MUST hold one paragraph that teaches four rules:

- A plot of a field takes its preset, and the preset draws the canonical figure of that field from one table.
- A statistic that the figure prints binds as a statistic of the chart block, and each statistic reads one cell of the pinned evidence.
- A second table that the figure draws beside its table binds as the track of the chart block.
- When a clustering orders an axis of a heatmap, its edge table binds as the tree of that axis. The axis takes the leaf order of the tree.

The paragraph MUST name no dataset and no preset list, because the chart guide of the prompt carries the presets and their channels. It MUST state no numeric anchor.

#### Scenario: The prompt carries the preset paragraph
- **WHEN** a reviewer reads the prompt module
- **THEN** one paragraph teaches the preset, the statistic of the chart block, the track of the chart block, and the tree of a clustered axis

#### Scenario: The paragraph names no data
- **WHEN** a reviewer reads the preset paragraph
- **THEN** the paragraph holds no dataset name and no numeral

### Requirement: The preview announces a rendered page as one durable chat part

When the preview passes and the stamp lands, `preview_report` SHALL emit one `data-report-rendered` part through the emit sink of its tool context. The part SHALL carry an `id` unique to the emission, the `renderedAt` ISO timestamp of the render, and the `title` of the rendered document. A record of a draft that no preview showed SHALL emit the same part, and a record of the draft that the last preview showed SHALL emit none. The tool SHALL NOT emit the part on any degraded arm, because a degraded arm shows no fresh report.

The part SHALL be a durable conversation part in the part registry, thus the display projection of the turn persists it in the position of its emission. A reload then shows the entry where the render ran.

The part is a placement record and a freshness signal only. The part SHALL carry no page path, no format field, no version internals, and no minted URL. The version store and the view read of the runtime SHALL stay the authority for what is viewable.

#### Scenario: A rendered page emits one part

- **WHEN** the agent calls `preview_report` and the preview passes
- **THEN** the tool emits exactly one `data-report-rendered` part, with a per-emission id, the ISO timestamp of the render, and the title of the document

#### Scenario: A degraded arm emits nothing

- **WHEN** the tool returns any arm other than `rendered`
- **THEN** the tool emits no part

#### Scenario: The part persists into the display projection

- **GIVEN** a turn whose loop records the conversation display
- **WHEN** the tool emits the part between two text runs
- **THEN** the persisted display of the turn holds the part between the two text runs

### Requirement: The view of a report turn keeps the seed

The view of a report turn MUST keep the first turn of the thread in front. The seed is that first turn, and it is the one record of the brief and of the working memory. No later record replaces it.

After an observation marker, or a summary marker of an older harness, the view MUST hold the seed, then the marker, then each later message. After a drop marker of an older harness, the view MUST hold the seed, the last good marker when one exists, and the kept turns. Thus a long session keeps its objective, and the agent never loses its brief. The seed carries a length bound, thus its cost in each view stays bounded.

A `conversation` thread MUST keep no head. Its view starts at the latest marker, and its working-memory record comes after the marker (see the chat-turn capability). Thus the first turn of a conversation holds no record that a later turn needs.

#### Scenario: A compacted report session keeps its seed first

- **GIVEN** a report thread whose turns passed the hard cap, and an observation marker in a later turn
- **WHEN** the next turn is prepared
- **THEN** the messages start with the seed, and then the observation marker

#### Scenario: A drop in a report session keeps the seed and the summary

- **GIVEN** a report thread with a summary marker and a later drop marker
- **WHEN** the next turn is prepared
- **THEN** the messages start with the seed, then the summary marker, and then the kept turns

#### Scenario: A conversation view starts at the summary

- **GIVEN** a `conversation` thread with an observation marker
- **WHEN** the next turn is prepared
- **THEN** the messages start with the observation marker, and no message of an earlier turn comes before it

### Requirement: The preview names the thread after the rendered document

After the stamp passes, the preview tool MUST give the trimmed title of the rendered document to `setAutoTitle` of the thread store, before it emits the `data-report-rendered` part. It MUST NOT write an empty title. A failed write MUST log a warning, and the tool MUST keep its result.

#### Scenario: A render names the thread

- **GIVEN** a report thread with the title "RNA-seq QC — Report 1"
- **WHEN** the preview renders a document with the title "Tumor microenvironment findings"
- **THEN** the tool gives "Tumor microenvironment findings" to `setAutoTitle`

#### Scenario: An empty document title changes nothing

- **WHEN** the preview renders a document whose title holds only whitespace
- **THEN** the tool does not call `setAutoTitle`

#### Scenario: A failed write keeps the render

- **WHEN** `setAutoTitle` fails
- **THEN** the tool logs a warning, and the result is the `rendered` arm

### Requirement: The read-only roster holds no sandbox tool
The roster of the agent MUST hold: the workspace read tools (`read_file`, `list_files`, `file_stat`, and `grep`), the workspace search, `inspect_run`, `inspect_data_profile`, the authoring tools, the pinned-artifact listing tool, and the render-and-preview tool. The roster MUST NOT hold a planner, a run launcher, a working-memory write, or a sandbox mutate surface. Thus no tool starts a run, no tool changes an analysis, and no tool starts a sandbox.

With no input, the listing tool MUST give the pinned artifacts in a deterministic order: the path and the file type of each artifact. For a `.csv`, a `.tsv`, a `.maf`, or a `.parquet` artifact, the entry also gives the count of the header columns, from a bounded read of the header. The header of a parquet file is its footer, and it MUST decode in a decode worker. One listing MUST hold at most one decode slot. The names of one artifact MUST hold at most 16 KiB of JSON, and the count MUST count each column. The listing MUST also give the pinned citation ids. The listing is bounded, and a truncated listing MUST carry the total count and a truncation marker.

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

### Requirement: The prompt obligations of report composition
The prompt of the agent MUST name its tools and their mechanisms, and it MUST NOT name a dataset, a path, or a format. The prompt MUST carry an explicit "Do NOT" list with the failure modes of report composition. The prompt MUST state that the agent grounds each claim through a reference, and that it does not transcribe a number from memory.

The prompt MUST teach the verification loop: preview, look, repair, and record only after a look at the current page. The record loop is unbounded: the agent records again after each accepted amend, thus the stored version always equals the page. The "Do NOT" list MUST name the visual spiral. The agent does not loop on a cosmetic doubt, and it records when the page reads clean.

The look step MUST carry the fault checklist. The agent examines the picture for these faults:

- clipped text, and a truncated number
- an overflowing card
- a raw column name on an axis
- an unreadable precision
- content that stayed invisible
- a number in the prose that disagrees with its card
- a printed zero probability
- a raster figure whose data sits in a pinned table
- a statistic baked inside an image
- a caption that promises what the plot does not show

A found fault is a repair, and never a note.

The prompt MUST teach the sliced look. A tall page arrives as consecutive top-to-bottom slices of the same page, in document order, and the agent reads the slices as one page. The prompt MUST state plainly that a truncated coverage — fewer captured pixels than total pixels — means the tail of the page was not seen: absent from the look, and not from the page. The prompt MUST state that only a whole look — one full shot, or slices that captured every pixel — makes an unseen section a real fault; under a partial look the agent judges what the pictures show and leaves the rest of the draft as it stands.

The prompt MUST name the listing tool as the orientation source for the pinned evidence. It MUST state that a reference names the path alone, and that the session stamps the hash. The "Do NOT" list MUST name the hash probe: the agent never guesses a hash, it never types one, and it never adds a block to read a hash from a refusal.

The prompt MUST state that the literature references compose as citation blocks, against the citation ids of the pinned evidence. It MUST name the listing tool as the route to the pinned citation ids. It MUST state that a citation outside the pinned evidence does not resolve, and that the agent reports it instead of an inline workaround. The agent builds no References section: a citation block sits beside the content it supports, and the References appendix is the list.

The prompt MUST carry the narrative spine. Before the first block, the agent composes the argument outline: the question, the approach, the findings in order of strength, the negative result in its honest place, the interpretation, and the limits. The flow of a paper, without the chapter names. No table and no chart appears before the sentence that tells the reader what to see in it. The summary mirrors the spine, and the order of the findings of the brief decides the order. Each section opens with its topic sentence.

The prompt MUST carry the chart-first rule: prefer a chart block when a table artifact holds the data, and reach for a figure image only when no table does.

The prompt MUST carry the headline obligations. The headline row leads with the cohort and the yield. When the pinned evidence gives no cohort value, the headline leads with what the evidence gives, and the report leaves out the absent value. A caveated value is not a headline. A summary holds three cards or more, and with fewer than three values it holds no card row, unless the person asks for one. The card set carries its own contrast, and the prose rounds to the short form that the look confirms.

The prompt MUST carry the second-session obligations:

- The agent never transcribes a zero p-value into a sentence. It writes that the value sits below the resolution of the test, and the page renders the honest bound.
- The agent names a gene set in reader words, and the raw token stays in the table and the appendix.
- The named case of the chart-first rule is an obligation with an artifact test. A pinned ranked-set table takes the horizontal bar. A busy category set is not an exemption, because the horizontal bar exists for that shape.
- The agent quotes a number as the page prints it, and the look confirms the agreement.
- A metric binds a numeric cell, and an enumeration of three or more parallel points composes as the typed list.
- The agent declares the column meanings and the display labels on a table binding, and it sets the row bound on a large table.
- The bound has two sizes. A tight bound serves an evidence table, and a wide bound serves a browsable table. The data rides an asset, thus a wide bound costs the page nothing.
- The agent settles the add arguments before the call, thus no block lands as a probe.

The "Do NOT" list MUST name the zero-p transcription, the raw-token prose, and the hand-built reference section.

#### Scenario: The prompt teaches the zero-p rule
- **WHEN** a reviewer reads the prompt module
- **THEN** the zero-p transcription is a named fault, with the below-resolution phrasing as the alternative

#### Scenario: The prompt teaches the named chart case as an obligation
- **WHEN** a reviewer reads the prompt module
- **THEN** the ranked-set case carries its artifact test, and the busy-category exemption is refused in words

#### Scenario: The prompt teaches the declaration and the bound
- **WHEN** a reviewer reads the prompt module
- **THEN** the column-meaning declaration, the display labels, the row bound, and the two bound sizes are named obligations

#### Scenario: The prompt bans the hand-built reference section
- **WHEN** a reviewer reads the prompt module
- **THEN** the References-section ban is present, and the citation-beside-content rule stands as the alternative

#### Scenario: The prompt stays free of environment detail
- **WHEN** a reviewer reads the prompt module
- **THEN** no dataset name, no path, and no format promise is present

#### Scenario: The prompt teaches the loop order
- **WHEN** a reviewer reads the prompt module
- **THEN** the loop order, the unbounded record loop, and the visual-spiral anti-pattern are present

#### Scenario: The prompt teaches the path-only rule
- **WHEN** a reviewer reads the prompt module
- **THEN** the listing tool is the named orientation source, and the hash-probe anti-pattern covers a typed hash

#### Scenario: The prompt teaches the citation blocks
- **WHEN** a reviewer reads the prompt module
- **THEN** the citation-block rule and the pinned-evidence bound are present

#### Scenario: The prompt carries the fault checklist
- **WHEN** a reviewer reads the prompt module
- **THEN** the look step names the raster-figure fault, the baked-statistic fault, and the caption-promise fault beside the earlier faults

#### Scenario: The prompt carries the narrative spine
- **WHEN** a reviewer reads the prompt module
- **THEN** the spine order, the topic-sentence rule, and the evidence-after-its-sentence rule are present

#### Scenario: The prompt carries the chart-first rule
- **WHEN** a reviewer reads the prompt module
- **THEN** the chart-over-figure preference and its table condition are present

#### Scenario: The prompt carries the headline obligations
- **WHEN** a reviewer reads the prompt module
- **THEN** the cohort-and-yield lead, the caveated-value ban, the three-card rule, and the rounding agreement are present

#### Scenario: The prompt teaches the sliced look
- **WHEN** a reviewer reads the prompt module
- **THEN** the sliced look reads as one page in document order, and a truncated coverage names the unseen tail as absent from the look and not from the page

### Requirement: A script derives a small table

The report agent MUST have `read_table` and `write_derived` as script tools, thus a derivation of a table of up to 16 MiB starts no container. `read_table` MUST read only a member whose bytes match its pinned hash. `write_derived` MUST write a new name under the derived directory of the session, and its record MUST hold each input that the script read, the code of the script, and the output hash. A larger table does not derive. A name with no extension MUST land as a CSV file with the extension `.csv`.

#### Scenario: A script derives a table with no container

- **WHEN** a script reads a pinned table, sums a column by group, and writes `by_group.csv` with the pinned table as its input
- **THEN** the session state holds one derivation record with the source hash, the script text, and the output hash
- **AND** no sandbox starts

#### Scenario: A script with a landed record does not run again

- **GIVEN** a script whose derivation record landed, and then the host stopped
- **WHEN** the step of the script runs again
- **THEN** the script does not run, the agent reads the path of the table, and no second record lands

#### Scenario: A pinned table whose bytes changed

- **WHEN** a script reads a pinned table whose bytes no longer match the pinned hash
- **THEN** the call throws an Error that says that the table changed after the pin

#### Scenario: The scripts of a session stay beside its page

- **WHEN** a script runs in the report thread `t-1`
- **THEN** its code is at `report-sessions/t-1/scripts/{invocationId}.js`

#### Scenario: A name with no extension

- **WHEN** a script writes the derived table `headline_summary`
- **THEN** the session holds `derived/headline_summary.csv`, and the call gives that path for a block to bind

### Requirement: A derived table is a member of the session

The gateway MUST serve each derivation record of the session as a member of the pinned snapshot, keyed by its output path and its output hash. Thus a derived table binds, resolves, and chains the same as a pinned table. The stored pin MUST NOT change.

#### Scenario: A block binds a derived table

- **GIVEN** a session whose derivation record names `report-sessions/t-1/derived/by_group.csv`
- **WHEN** a chart block binds that path
- **THEN** the reference resolves against the output hash of the record

### Requirement: The edits of the draft run in a script

The report agent MUST hold `add_block`, `change_block`, `remove_block`, `move_block`, `set_title`, `read_outline`, and `read_block` as script tools, and it MUST NOT declare one of them as a tool. It MUST hold `finish_draft`, `list_pinned_artifacts`, `preview_report`, `look_at_block`, and `record_report_version` as tools. Each edit MUST declare its result type, thus a script reads `applied` and the refusal of a refused edit.

#### Scenario: The roster of the report agent

- **WHEN** the report agent is built
- **THEN** its script tools hold the seven edits and reads of the draft, and its tools hold none of them
- **AND** its tools hold `preview_report`, `look_at_block`, and `record_report_version`

#### Scenario: A refused edit in a script

- **WHEN** a script calls `add_block` with a block id that the draft holds
- **THEN** the call gives `applied: false` with the refusal, and the script continues

### Requirement: The record removes the ledger row of each pruned derived table

After a version lands, the record removes the file of each derived table that no block of the recorded report binds. For each file that it removes, or that is already absent, the record MUST delete the session row (the owner is a thread or the analysis) of that path from the artifact ledger. A file that stays on disk MUST keep its row. A failed delete MUST go to the log, and the version MUST stay recorded.

#### Scenario: A derived table that the report does not bind

- **GIVEN** a session with the derived tables `by_group.csv` and `unused.csv`, each with a ledger row, and a report that binds only `by_group.csv`
- **WHEN** the record lands
- **THEN** the file and the ledger row of `unused.csv` are gone, and the file and the row of `by_group.csv` stay

### Requirement: A thin brief gives an outline proposal before the report
A brief with no findings is thin. On a thin brief, the prompt MUST tell the agent to propose an outline before the first block: a list of 3 to 5 findings from the pinned evidence in order of strength, or fewer when the evidence holds fewer, then the audience and the length. The agent MUST ask if the outline is right, end its turn, and add no block before the person answers. A reply that accepts or changes the outline starts the draft. A reply that asks a question gets an answer, and the outline stays open.

#### Scenario: A thin brief gets an outline
- **GIVEN** a report session whose brief names no findings
- **WHEN** the person asks the agent to start
- **THEN** the agent replies with an outline: a list of 3 to 5 findings, the audience, and the length
- **AND** the reply asks if the outline is right
- **AND** no block lands in the draft in that turn

### Requirement: A brief with findings starts the draft
A brief that names its findings MUST NOT get an outline proposal: the agent composes the report from those findings, and it does not add findings that the brief does not name.

#### Scenario: A brief with findings starts the draft
- **GIVEN** a report session whose brief names its findings
- **WHEN** the person asks the agent to start
- **THEN** the agent adds blocks to the draft

### Requirement: The preview gives the report as the person sees it
The preview tool MUST run the finish first. A gap list MUST return as data. On a pass, the tool MUST resolve each reference and build the report view, and it MUST give for each block with a value the text that a reader sees: the printed metric, the header labels and the first rows of a table in printed form with its row counts, and the type, the axis titles, the series, and the drawn points of a chart. It MUST write no file. An unresolved reference, a resolver absence, a value problem, and a view past its limit MUST each be a typed outcome that names the cause. On a pass, the tool MUST stamp the hash of the draft on the session state.

#### Scenario: The agent reads the printed number
- **WHEN** the preview passes over a metric that binds `0.0000381`
- **THEN** the result holds the text `3.8e-5` for that block

#### Scenario: An unfinished draft returns the gaps
- **WHEN** the agent calls the preview on a draft with an empty section
- **THEN** the result carries the gap list, and no stamp lands

#### Scenario: A view past the limit
- **WHEN** the figures of the draft pass the limit of the view
- **THEN** the outcome names the largest blocks and their sizes

### Requirement: The prompt teaches the look at each chart
The prompt MUST teach this loop: preview, compare each printed number with the prose, look at each chart that is new or changed, repair, and record. The prompt MUST state that the record refuses while a chart has no look at its current form, and that a change of prose needs no look. The prompt MUST name the faults that only a picture shows: clipped or covered text, a raw column name on an axis, an unreadable scale, an empty plot, and a caption that promises what the plot does not show. The prompt MUST state that a person exports the HTML file and the Word file from the report, and prints a PDF, and that no script makes one.

#### Scenario: The prompt teaches the short loop
- **WHEN** a reviewer reads the prompt module
- **THEN** the look at each new or changed chart is present, and no line names a page, a slice, a coverage, a console, or a request

#### Scenario: A person asks for a PDF
- **GIVEN** a finished draft
- **WHEN** the person asks for the report as a PDF
- **THEN** the agent records the version and tells the person to export or print it, and it calls no script tool for a file

### Requirement: The report tools name their calls
The report tools MUST give a call detail that names their subject. `add_block` names the kind, with the title of a section or the file name of a bound artifact. `change_block`, `move_block`, and `remove_block` name the block id. On an ok outcome, `preview_report` names the count of its blocks. `record_report_version` names the version on a creation, and it names the replacement on a later record. `look_at_block` names the blocks and the count that it showed, and the listing tool names the listed count with the truncation.

#### Scenario: An added section names its title
- **WHEN** the agent adds a section block titled "Summary"
- **THEN** the call line reads the kind and the title

#### Scenario: An added table names its file
- **WHEN** the agent adds a table block bound to a workspace path
- **THEN** the call line reads the kind and the file name of the path

#### Scenario: A re-record names the replacement
- **WHEN** the agent records on a thread that holds a version
- **THEN** the call line names the update, and it does not read as a refusal

### Requirement: The prompt holds the chart guide of the block contract
The prompt MUST hold the text of the block contract that gives each chart type and the channels that it reads. The prompt MUST take the text from the contract, thus one source holds it. The catalog of the script tools shows the fields with no meaning, thus without the guide the agent does not know that a survival curve can show the number of subjects at risk, or that a forest plot can show its p-values.

#### Scenario: The guide of the contract is in the prompt
- **WHEN** a reviewer reads the system prompt of the report agent
- **THEN** it holds the description of the chart type field of the block contract, word for word

### Requirement: The prompt says how a claim prints
The prompt MUST hold the text of the block contract that says how a claim prints: the page prints the sentence as the agent wrote it, and a binding prints only its marker. The prompt MUST take the text from the contract.

#### Scenario: The rule of the contract is in the prompt
- **WHEN** a reviewer reads the system prompt of the report agent
- **THEN** it holds the description of the prose field of a claim, word for word

#### Scenario: A claim carries its number
- **WHEN** the agent writes a claim about the fold change of one gene, and binds the cell of that fold change
- **THEN** the sentence of the claim holds the fold change

### Requirement: A report turn gets the preferences of the person

When the view of a `report` thread holds no valid `memory-card`, the turn assembly MUST add one with the newest 20 active preferences of the person, in the organization of the session. The card MUST hold no entry of the analysis memory. The preferences MUST NOT be a part of the seed. The card MUST be under the organization check of a conversation card (see the memory-module capability).

#### Scenario: A preference of a chat reaches a report

- **GIVEN** a person stated a preference in a chat
- **WHEN** the same person runs the first turn of a report in the same organization
- **THEN** the turn adds one card with this preference, and the next turn adds none

#### Scenario: A person with no preference

- **WHEN** a person has no active preference, or the session has no organization
- **THEN** the turn adds no card

#### Scenario: Another organization or another person

- **WHEN** a report turn runs for another person, or in another organization
- **THEN** the turn holds no preference of the first person or of the first organization

### Requirement: The report agent uses the preferences, and names the limit of the reference list

The prompt MUST tell the agent to apply each preference that touches a report, and that the brief and a request of the session win over a preference. The prompt MUST state that the reference list has one form, and that the agent tells the user this limit when a preference names another citation style.

#### Scenario: A citation style that the report cannot print

- **GIVEN** a preference for a citation style
- **WHEN** the person asks for this style in a report
- **THEN** the agent says that the reference list has one form

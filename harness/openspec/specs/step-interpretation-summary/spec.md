## Purpose

Defines how each sandbox step produces a post-step interpretive summary of the
computation it just performed — the object shape, the dedicated sub-agent that
writes it, where the markdown is persisted and indexed, and the turn budget.

The summary is written by a **dedicated `step-summary-writer` sub-agent**, not by
the step's own agent and not as a no-tool memory recall. The reason is the
deliverables contract owned by the harness-sandbox-agents spec: because a step
agent's deliverable is its *persisted files* (and it declares inability via a
blocker rather than improvising an inline stdout result), the transcript is
trustworthy by construction. So the summarizer is given the step's in-memory
transcript for narrative AND a single scoped `read_file` tool, and is instructed
to ground every quantitative claim in a persisted output file rather than lifting
numbers from ephemeral `execute_command` stdout — instead of being blinded with
`tool_choice: none` to fight confabulation. The markdown body is the single
source of truth: it is rendered verbatim by the UI and embedded verbatim into the
per-analysis vector index with `type: "summary"`. Literature grounding is a
separate concern handled by the run-synthesis step, not by this summary turn.

## Requirements

### Requirement: StepSummary object shape

`StepSummary` SHALL consist of exactly three string fields — `stepId`, `agentId`,
and `markdown` — defined by `StepSummarySchema` and produced via
`StepSummarySchema.parse`. The `markdown` body SHALL carry the agent's full
free-form prose (headings, bullets, inline code as it chooses); no structured
findings/evidence/quality fields SHALL be persisted or validated beyond the three
string fields. The host MUST NOT append text to the markdown of the agent.

#### Scenario: Markdown summary object shape

- **WHEN** the summarizer produces a non-empty result
- **THEN** `StepSummarySchema.parse({ stepId, agentId, markdown })` yields an object with exactly those three fields
- **AND** the `markdown` body is the verbatim text of the agent's accepted `submit`

#### Scenario: The markdown body is not structurally validated

- **WHEN** the summary is produced
- **THEN** no schema is applied to the internal structure of the markdown — any well-formed string passes

### Requirement: Claims are grounded in persisted output files

The summary SHALL report only numbers that exist in a persisted output file of the
step. A value that appears only in command stdout SHALL NOT be reported. The agent
can open an output file with `read_file`. When the step produced no
output files, the agent SHALL state that plainly and SHALL NOT synthesize results
no artifact backs.

#### Scenario: A quantitative claim is read from a file

- **WHEN** the agent reports a computed number
- **THEN** the number comes from a persisted artifact, not from `execute_command` stdout

#### Scenario: Honest empty on no outputs

- **WHEN** the step produced no output files
- **THEN** the summary states the step produced no output files and synthesizes no unbacked results

### Requirement: summary.md is written by plain writeFile and is non-fatal

`generateStepSummaryAndWrite` SHALL persist a non-empty summary to
`summary.md` in the step directory `runs/{runId}/{stepId}/`, beside the work
directory of the agent, using the Node `writeFile` (`node:fs/promises`). The write
MUST be confined to the step directory. A write failure
SHALL be logged as a warning and SHALL NOT fail the step; the summary SHALL still
be returned for vector indexing. An empty/whitespace summary, a summary-loop
throw, or no accepted `submit` SHALL yield `undefined` (logged, and
`incrementSummaryNullCount` bumped) with no file written, and the workflow SHALL
continue.

#### Scenario: summary.md written on non-empty markdown

- **WHEN** the summarizer returns non-empty markdown
- **THEN** the workflow writes it to `runs/{runId}/{stepId}/summary.md` via `writeFile`

#### Scenario: Empty or failed summary is non-fatal

- **WHEN** the summarizer returns `undefined` (empty text, a loop throw, or no accepted `submit`)
- **THEN** no `summary.md` is written, a warning is logged with the step id and agent id, `incrementSummaryNullCount` is bumped, and the step is not marked failed

#### Scenario: Write failure is non-fatal

- **WHEN** writing `summary.md` throws
- **THEN** the failure is logged as a warning and the step is not marked failed

### Requirement: The step summary continues the conversation of the step agent

`generateStepSummary` MUST run a continuation of the conversation of the step agent (refer to the harness-agent-loop capability), under the accounting agent id `"step-summary-writer"`. The continuation derives its session through `forSubAgent(session, "step-summary-writer")`. It MUST use the agent definition, the provider, and the transcript of the task. When a file-metadata exchange exists, the conversation MUST also hold the messages of that exchange.

The continuation MUST use a cap of 12 requests, and its request MUST state the cap. Its mask MUST let only `submit`, `read_file`, `grep`, and `read_tool_output` run. The four are declared tools of the step agent, and the two file tools resolve a path against the work directory of the step. `read_tool_output` reads the rest of a `read_file` result that the loop cut. The continuation MUST run with the tool output store of the task.

Its request MUST be the summary instructions and the list of the output files. It runs with a no-op `emit`, inside the `DBOS.runStep` wrapper of the stage. Thus each of its calls runs directly, with no step of its own. The summary text MUST be the text of the last accepted `submit` of the continuation.

The transcript is the in-memory `runLoop` `messages` array of the workflow body. The loop answers each unanswered call of the task at its exit. Thus the continuation gets a valid transcript, and it removes no message from it.

#### Scenario: The summary continuation lets only submit and the read tools run

- **WHEN** `generateStepSummary` runs
- **THEN** the continuation sends the system prompt and the tools of the step agent, and its cap is 12
- **AND** its mask lets only `submit`, `read_file`, `grep`, and `read_tool_output` run
- **AND** each usage record of the continuation carries the `agentId` `step-summary-writer`

#### Scenario: The transcript reaches the request unchanged

- **GIVEN** a transcript whose last assistant message carried a tool call that the loop answered with the not-run result
- **WHEN** the summary continuation sends its request
- **THEN** the request holds each message of the transcript unchanged, and the summary request comes after them

### Requirement: The summary is an item with its own role

The registration of a step MUST add the written summary to the artifacts of the step, with the role `summary`. The walk of the step directory MUST leave the summary out, because the host writes it after the walk. The file list of the step outputs MUST NOT hold the summary. A reader MUST find the summary of a step at `runs/{runId}/{stepId}/summary.md`. When that file is absent, the reader MUST read `runs/{runId}/{stepId}/output/summary.md`, because a step that ran before the work directory existed holds its summary there.

#### Scenario: A summary registers as a summary

- **WHEN** a step writes a non-empty summary
- **THEN** the item `runs/{runId}/{stepId}/summary.md` has the role `summary`

#### Scenario: A step of an earlier version

- **GIVEN** a completed step that holds only `runs/{runId}/{stepId}/output/summary.md`
- **WHEN** the synthesis reads the summaries of the run
- **THEN** it reads that file

### Requirement: The summary is a note that a search finds

When a non-empty summary exists, the pipeline SHALL write the markdown as the words of the note on the item of the summary, with an embedding of the composed text (see the `project-file-index` spec). A failure SHALL be logged and SHALL NOT fail the step.

#### Scenario: A summary is found by its meaning
- **WHEN** the pipeline ends for a step with a non-empty summary, and an agent searches for a finding of it
- **THEN** a hit gives the summary path, the type `summary`, the run, and the step

#### Scenario: A failed embedding keeps the summary
- **WHEN** the embedding fails
- **THEN** the note lands with no embedding, the failure goes to the log, and the step completes

### Requirement: The summary of a step can hold one result line

The call that gives the step summary MUST take one optional line with the result of the step. The line MUST need no other model request. The `data-step-summary` part MUST hold the line, and it MUST have no such member when there is no line. The harness MUST drop a line that is empty, that is longer than 100 characters, or that has a number that the summary does not have. A dropped line MUST NOT change the summary. A thousands separator MUST NOT make two numbers different. A different sign MUST make them different. A digit inside a name, for example `ISG15`, MUST NOT count as a number.

#### Scenario: A step with a result

- **GIVEN** a summary that says that 2,300 cells stay after the filter
- **WHEN** the step agent gives the line `2300 cells after the filter`
- **THEN** the part holds the summary and the line

#### Scenario: A number that the summary does not have

- **WHEN** the line says `2,400 cells after the filter`, and the summary says 2,300
- **THEN** the part holds the summary and no line

#### Scenario: A step with nothing to say

- **WHEN** the step agent gives a summary and no line
- **THEN** the part holds the summary, and it has no member for the line

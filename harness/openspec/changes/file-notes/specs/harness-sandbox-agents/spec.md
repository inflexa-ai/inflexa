# Spec Delta

## MODIFIED Requirements

### Requirement: Post-step interpretation continues the conversation of the step agent

The post-step producers `generateFileMetadata` and `generateStepSummary` MUST each run as a continuation of the conversation of the step agent (refer to the harness-agent-loop capability). Each continuation MUST use the agent definition, the transcript, the provider, and the session of the task. Thus each request extends the prefix that the task cached, and each thinking block of the task stays valid. The producers live at `harness/src/execution/artifact-metadata.ts` and `harness/src/execution/step-summary.ts`.

Workflow loops keep no `messages` table. The workflow body holds the transcript in memory, and a reconstruction from `operation_outputs` is read-side only.

Both masks MUST let the read-only tools `read_file`, `grep`, and `read_tool_output` run. Thus the summary can back each number with a persisted file, and the describer can read a file when its path is not enough. A `read_file` result that is longer than the cap of the loop comes back as an excerpt, and `read_tool_output` reads the rest. A mask does not change the prefix of a request.

Each continuation MUST run with the tool output store of the task. Thus the loop of a continuation keeps the text of a long result, and a reference of the task stays readable.

The file-metadata continuation MUST use the accounting agent id `file-metadata-describer` and a cap of 8 requests. Its mask MUST let `submit_file_metadata`, `read_file`, `grep`, and `read_tool_output` run. Its request is the text of the describer instructions, the kinds, and the output files of the step: each set of equal files on one line, and each other file by its path.

`submit_file_metadata` MUST take the notes of the file-notes capability, and it MUST resolve each target against the output files of the step. The request MUST ask for a note on each deliverable and on the data that a later step or a person will open, and for one note on equal files. The tool MUST NOT ask for a note on each file. No format is out. The last accepted submission is the result, a submission that was not accepted gives no note, and a file with no note keeps its facts only.

The step-summary continuation MUST run after the file-metadata exchange, over the transcript and the messages of that exchange. Thus it reads the cache that the exchange wrote. It MUST use the accounting agent id `step-summary-writer` and a cap of 12 requests. Its mask MUST let `submit`, `read_file`, `grep`, and `read_tool_output` run. When the file-metadata stage gives no exchange, the summary MUST continue the transcript directly.

The summary continuation MUST return `{ stepId, agentId, markdown }` from the last accepted `submit` of the continuation, validated by `StepSummarySchema`. With no accepted `submit`, or a throw, it MUST return `undefined`, and a summary failure MUST NOT fail the step. The accepted summary is the `step.submitted` item of the run agent.

Each producer MUST stay inside its `DBOS.runStep` wrapper. The file-metadata step MUST return the messages of its exchange with its notes. Thus a replay gives the summary the same prefix. A step agent can lack `submit_file_metadata`. Then the body MUST log one warn and give no note, with no model call.

#### Scenario: The metadata continuation extends the prefix of the task

- **GIVEN** a step whose task ended on a text reply
- **WHEN** the file-metadata continuation sends its first request
- **THEN** the request carries the system prompt and the tools of the step agent, and its messages start with the transcript of the task, byte-identical

#### Scenario: Metadata describer is lossless

- **GIVEN** a step whose continuation gives a note for one of its three outputs
- **WHEN** the step completes
- **THEN** each of the three outputs is registered and indexed with its facts, and one of them has a note

#### Scenario: Equal plots get one note

- **GIVEN** a step that wrote 40 plots of one name pattern, a table, and an `.h5ad` object
- **WHEN** the step agent submits a note on the set of the plots, on the table, and on the object
- **THEN** the submission is accepted, and the note of the set speaks for each of the 40 plots

#### Scenario: The summary continues after the metadata exchange

- **GIVEN** a step whose file-metadata continuation recorded descriptions
- **WHEN** the summary continuation sends its request
- **THEN** its messages start with the transcript of the task and the messages of the metadata exchange, byte-identical

#### Scenario: The describer reads a file before it submits

- **GIVEN** a file-metadata continuation whose model reads a file with `read_file`, then calls `submit_file_metadata`
- **WHEN** the continuation returns
- **THEN** the read ran, and the note of that file is in the result

#### Scenario: The summary continuation runs only the read tools

- **GIVEN** a summary continuation whose model calls `read_file` and `write_file` in one reply
- **WHEN** the loop dispatches the calls
- **THEN** `read_file` runs, and `write_file` gets the error result of the mask
- **AND** a later `submit` of the summary runs

#### Scenario: Summary loop grounds claims via read_file

- **GIVEN** a summary continuation over the transcript of the step, whose mask lets `read_file` run
- **WHEN** the continuation writes the summary
- **THEN** it can read the persisted output files to ground its claims, and it does not depend on the stdout of a command

#### Scenario: A continuation reads the rest of a long read

- **GIVEN** a summary continuation whose `read_file` result has 90,000 characters
- **WHEN** the model calls `read_tool_output` with the reference of the excerpt
- **THEN** the call runs, and it gives a page of the kept text

#### Scenario: Empty or failed summary is non-fatal

- **WHEN** the summary continuation returns an empty final text or throws
- **THEN** `generateStepSummary` MUST return `undefined`
- **AND** the workflow body MUST continue, and the step does not fail

#### Scenario: An agent with no output tool falls back

- **GIVEN** an embedder whose `buildAgent` does not give the file-metadata cell to the agent
- **WHEN** the post-step pipeline runs
- **THEN** the body logs one warn, and no file gets a note, with no model call

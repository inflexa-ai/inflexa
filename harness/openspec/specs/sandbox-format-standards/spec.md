# sandbox-format-standards Specification

## Purpose

Defines the standards that the sandbox agents apply, and where each one lives.
The environment layer (`sandboxOrientCorePrompt`, `harness/src/prompts/sandbox-standards.ts`)
holds the facts of the sandbox and goes to each agent that runs commands in it.
The step contract (`sandboxAnalysisStepStandardsPrompt`) holds what the harness
and the later steps read back: the briefing, the scope, the output contract, the
data containers, the five subdirectories, and the findings. It goes only to the
plannable analysis-step agents (opt-out via `appendAnalysisStepStandards: false`).
How an agent works (the language, the scripts) is in the body of
each step agent. The path model is in the descriptions of the file tools, which
agents without a sandbox hold too.

Neither prompt layer names a concrete path, id, or any other per-step value, and
neither carries a placeholder for one. The system prompt `createSandboxAgent`
composes is a **pure function of the agent type**: two steps of one run, and two
runs of one analysis, send a byte-identical prefix. That is a caching property,
not a style rule — a per-step-unique system string cannot be reused by the
provider's prompt cache, so every step would pay a full cache write and read
nothing back.

The concrete paths therefore ride in the step's **seed** — its first user message,
composed per dispatch by `composeStepBriefing` (`harness/src/prompts/briefing.ts`),
whose `renderWorkspace` section names the in-sandbox working directory and the
read-only analysis root. The prompt layers teach the path *model*; the seed
supplies the *paths*.

## Requirements

### Requirement: Python-first language policy

The body of each step agent MUST state Python as the default language, and R
when the method has no mature Python implementation.

#### Scenario: The body states the default language

- **WHEN** the system prompt of `analyst` or `drug-analyst` is assembled
- **THEN** it states Python as the default and R for a method with no mature Python implementation

### Requirement: Each output has a format that a reader understands

`sandboxAnalysisStepStandardsPrompt` MUST name the default formats of the data that a step writes, with the reason: Parquet for a table, `.h5ad` for an annotated matrix, and OME-TIFF (`.ome.tif`) for an image. The reason is that these formats keep the types and the exact values, that Python and R both read them, and that a large table loads faster than text. The prompt MUST name only a format that both Python and R read back in the sandbox.

An image is pixel data or a label mask, and not a figure. The prompt MUST state that the metadata of the image file gives the names of the channels and the size of a pixel, when they are known.

The prompt MUST name the cases that keep a different format: a format that the request or the next tool asks for, and a small table whose only reader is a person. No file of a step is a copy of another, thus a step writes no CSV copy of a Parquet table. The rule is about data, and the picture rule below holds the format of a picture. A reader understands each file without the script that made it. The prompt MUST NOT give a list of fixed column names.

A template step keeps the outputs of its template in the files and the formats that the template writes. The template-step section MUST state this.

#### Scenario: The prompt states the principle

- **WHEN** a plannable analysis-step agent's prompt is assembled
- **THEN** it names Parquet for a table, `.h5ad` for an annotated matrix, and OME-TIFF for an image, with the reason, and it names no fixed column name

#### Scenario: A later step reads the table

- **WHEN** a step writes a table for a later step, and the request names no format
- **THEN** the step writes the table as Parquet, with no copy in a text format

#### Scenario: A later step reads the image

- **WHEN** a step writes an image with known channels and a known pixel size for a later step, and the request names no format
- **THEN** the step writes the image as an OME-TIFF whose OME-XML gives the names of the channels and the pixel size

#### Scenario: A person asks for a format

- **WHEN** the request asks for an Excel or a CSV file
- **THEN** the step writes that file in the format of the request

### Requirement: A step leaves a table for each chart, and a picture only when it must

`sandboxAnalysisStepStandardsPrompt` MUST state that the app draws a live chart from a table, and that a step writes the data of a finding as such a table: one row for each point, with the names, the groups, and the marks as columns. A result that is larger than a chart can read stays whole, and the step writes the rows of the chart beside it. It MUST let a step make a picture file only when the task asks for one, or when no chart of the app can show it and it needs a library or a computation of the sandbox. Such a picture is one picture in one format: a PDF for a paper, else a PNG. The task can ask for more. The planner prompt MUST ask a step for a picture file under the same two conditions only.

#### Scenario: A chart of the app can show the result

- **WHEN** a step marks the samples with an unusual library size, and the task asks for no picture
- **THEN** the step writes a table with the mark as a column, and no picture file

#### Scenario: Only a library can draw the result

- **WHEN** a step builds the tree of a set of isolates
- **THEN** the step leaves one picture of the tree, in one format

#### Scenario: A person asks for a figure for a paper

- **WHEN** the request asks for a figure for a paper
- **THEN** the step leaves that figure as one file

### Requirement: The agent gives its working directory its own structure

`sandboxAnalysisStepStandardsPrompt` SHALL state that the deliverable of an
analysis step is persisted files in its working directory, and that the agent
gives that directory its own structure. The prompt SHALL NOT name a fixed set
of artifact subdirectories, because the host pre-creates none. The prompt MUST
state that the host writes the summary of the step beside the working directory,
thus the agent writes no summary of the step.

#### Scenario: No fixed subdirectories

- **WHEN** a plannable analysis-step agent's prompt is assembled
- **THEN** it names no fixed set of writable subdirectories

### Requirement: The step seed carries the concrete paths, not the system prompt

The seed of a step is its sole initial user message. `composeStepBriefing` (`harness/src/prompts/briefing.ts`) MUST compose it from these parts:

- the instruction fields of the plan step: `name`, `question`, `description`, `context`, `constraints`, `acceptance_criteria`, and `caveats`. The seed skips each empty field.
- a Workspace section from `renderWorkspace`, which names the two in-sandbox paths as they are.
- a Sandbox section from `renderSandbox`, which says that the step holds no sandbox at its start. The profiler holds its lease before its loop, thus its seed has no such section.
- a Template contract section from `renderTemplateContract(brief)`, when the step is a template step and the parent retrieved the contract of its template.
- a read-only copy of the goal and the constraints of the memory of the analysis, under its own heading (see the memory-module capability).
- the request that the plan answers, under `## The request of the analysis`, when the stored plan carries one. The planner stores the `request` that `start_agent` gave it as the `request` of the plan, and the run input snapshots it. The seed bounds it to 8000 characters.

Each value for one step MUST be in the seed and MUST NOT be in the system prompt. These values are the paths, the data orientation, the slots and the bound settings of the template, the copy of the analysis memory, and the result of each completed dependency. Thus the composed `systemPrompt` stays a pure function of the agent type and the kind of the step. The prompt cache of the provider can then use its prefix again for each step of each run.

#### Scenario: The seed names both paths

- **WHEN** `composeStepBriefing` composes the seed of a dispatched step
- **THEN** its Workspace section names the writable working directory (the cwd of the agent) and the read-only analysis root
- **AND** the task sections hold only the instruction fields of the step that have a value

#### Scenario: The seed carries the analysis memory

- **GIVEN** an analysis whose memory holds a goal or a constraint
- **WHEN** `composeStepBriefing` composes the seed of a dispatched step
- **THEN** the seed holds the section `## Analysis memory (read only)`
- **AND** the system prompt holds no text of that memory

#### Scenario: The system prompt is byte-identical across steps

- **GIVEN** two different steps of the same run with the same sandbox agent type
- **WHEN** the harness compares their `AgentDefinition.systemPrompt` strings
- **THEN** the strings MUST be byte-identical, with no path, no id, and no placeholder that has no value

#### Scenario: The template contract rides in the seed

- **GIVEN** a template step whose grounding names a template, and a composition that binds a template source
- **WHEN** `composeStepBriefing` is invoked for the dispatched step
- **THEN** the seed carries the `Template contract` section with the adaptable slots and the settings the plan binds
- **AND** the system prompt of the agent carries no slot name, no template reference, and no bound value

#### Scenario: The seed carries the request of the plan

- **GIVEN** a plan that a planner stored for a request that names the format of a deliverable
- **WHEN** `composeStepBriefing` composes the seed of a step of a run of that plan
- **THEN** the seed holds the section `## The request of the analysis` with the text of the request
- **AND** the system prompt holds no text of the request

### Requirement: The data-profiler prompt states that profiling is orientation, not quality control

The `data-profiler` prompt SHALL state its purpose: it produces the dataset's orientation
record — what the data *is*, so planning can proceed — and it does not perform quality
control, which belongs to analysis steps.

The prompt SHALL carry an explicit prohibition on per-file statistical quality work,
naming the measures it excludes: transition/transversion ratios, allele-frequency spectra,
replicate correlation, principal-component outlier detection, coverage depth, mapping rate,
duplicate rate, insert-size distribution, and GC bias. It SHALL NOT carry per-format
quality checklists.

The governing rule SHALL be that a check earns its place if it answers *what is this* and
not if it answers *is this good*. Whether a matrix holds raw or normalised counts is
identity and is kept; the zero-inflation level of that matrix is a verdict on quality and
is not. The distinction matters because the excluded measures require decoding files in
full, which is what made profiling cost scale with input size, and no consumer of the
profile reads them.

The prompt SHALL direct the agent that where a kind's description depends on content the
scan did not capture, it inspects **one** example file of that kind — not one per member.

#### Scenario: The prompt states the purpose

- **WHEN** the data-profiler prompt is read
- **THEN** it SHALL state that the profile is an orientation record and that quality control belongs to analysis steps

#### Scenario: The prompt excludes per-file quality measures

- **WHEN** the data-profiler prompt is read
- **THEN** it SHALL NOT instruct the agent to compute transition/transversion ratios, allele-frequency spectra, replicate correlation, principal-component outlier detection, coverage depth, mapping rate, duplicate rate, insert-size distribution, or GC bias

#### Scenario: Sampling is per kind, not per member

- **GIVEN** a kind of 800 members
- **WHEN** the agent needs content the scan did not capture
- **THEN** the prompt SHALL direct it to inspect one example file rather than one file per member

### Requirement: The prompt carries the substrate test and the category defaults

The `data-profiler` prompt SHALL carry the substrate test verbatim as the rule governing
split-versus-dimension decisions:

> Would a downstream step typically consume one value's files as a different substrate
> than another's?

Yes — split the set into groups. No — the values are variants of the same substrate:
keep the slot, bound to a dimension where it evidences one. Identity slots
(high-cardinality identifiers) are never split.

The prompt SHALL state that each vocabulary category carries a default treatment
(split-worthy or dimension-only), that the agent follows the default, and that deviating
requires a stated reason recorded with the group. The prompt SHALL require a stated
reason for every split, merge, and category assignment — the reasons are the audit
currency for decisions no deterministic check can validate.

#### Scenario: The test appears verbatim

- **WHEN** the data-profiler prompt is read
- **THEN** it SHALL contain the substrate test verbatim
- **AND** SHALL present the per-category default treatments from the shipped vocabulary

#### Scenario: A deviation carries its reason

- **WHEN** the agent departs from a category's default treatment
- **THEN** the prompt SHALL require the deviation's reason in the submission

### Requirement: The prompt probes the standard dimensions without forcing them

The prompt SHALL direct the agent to probe each entry of the shipped probe list —
subject, sample, condition/arm, timepoint, batch — and to record one of the explicit
outcomes: found (with observations), not found after looking (naming the searched files
and the reason), found but constant (an identity fact, not a dimension), or attested
(described in metadata but not evidenced in files). A probe's search SHALL name a
bounded, non-trivial searched set — the plausible metadata carriers, not one arbitrary
file.

The prompt SHALL state plainly that an empty or not-found answer is a correct and
complete answer. It SHALL NOT instruct the agent to apply every vocabulary category, and
dimensions off the probe list SHALL be recorded only when encountered during normal
orientation reading — no exhaustive column hunts.

#### Scenario: Every probe gets an outcome

- **WHEN** the agent submits its profile
- **THEN** each probe-list entry SHALL carry one of the four outcomes

#### Scenario: Not-found names its search

- **GIVEN** a dataset with no discernible timepoint
- **WHEN** the agent records the timepoint probe
- **THEN** the outcome SHALL be not-found with the searched files and reason
- **AND** SHALL NOT be an invented dimension

#### Scenario: The catalogue is not a checklist

- **WHEN** the data-profiler prompt is read
- **THEN** it SHALL NOT instruct the agent to find a dimension for every vocabulary category

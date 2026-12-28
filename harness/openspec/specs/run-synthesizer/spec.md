# run-synthesizer Specification

## Purpose
Defines the synthesis of a run by its run agent (`runner`): its tools, its own lookups, the checks of its `submit`, and the selection of its outcome.

## Requirements

### Requirement: The synthesizer reads the workspace and writes nothing

The run agent MUST declare the read tools of the workspace: `read_file`, `list_files`, `file_stat`, `grep`, `workspace_search` when an embedding provider is bound, and `inspect_data_profile`. `read_table`, `read_pdf`, and `list_archive` MUST be script tools. The run agent MUST hold no tool that writes a file. A step summary can omit a fact that a file of the run holds.

#### Scenario: No write tool

- **WHEN** the tools of the run agent are resolved
- **THEN** they hold `read_file` and no `write_file` or `edit_file`

### Requirement: The synthesizer looks up its evidence itself

The lookups of the run agent MUST be the tools of the connectors of the catalog agent `runner`. Its default connectors MUST give the lookups that the synthesizer held before: the gene, protein, annotation, interaction, PubMed, citation, drug-gene, and preclinical lookups. The lookups MUST be script tools of `run_script`.

#### Scenario: The lookup inventory

- **WHEN** the built-in `runner` is built with its default connectors
- **THEN** its script tools hold `search_gene`, `search_protein`, `lookup_annotation`, `search_interactions`, `pubmed`, `resolve_citation`, `drug_gene_interactions`, and `gene_preclinical_profile`

#### Scenario: The runtime passes the lookups to the synthesis

- **WHEN** `assembleCoreRuntime` builds the run agent
- **THEN** the run agent holds the lookups of the connectors of `runner`, with the shared `CitationResolver`

### Requirement: The submit of the run agent refuses a PMID that no lookup of the run returned

Each lookup MUST record the PMIDs of its ok result: each value under a `pmid` or `pmids` key, at any depth, outside the keys `input`, `normalized`, `supplied`, and `query`. The `submit` of the run agent MUST refuse each numeric PMID in `findings[].references[].pmid` and `keyReferences[].pmid` that no lookup of the run agent recorded. The message is `pmid "<id>" is in no lookup result of this run`.

#### Scenario: A PMID before its lookup is refused, and the same PMID after its lookup is accepted

- **GIVEN** a run agent that made no lookup
- **WHEN** it submits a synthesis that cites the PMID `12345678` in a finding and in `keyReferences`
- **THEN** each of the two paths gets the issue `pmid "12345678" is in no lookup result of this run`
- **AND** after a `pubmed` lookup that returns `12345678`, the same submission is accepted

#### Scenario: The PMIDs at each depth count

- **WHEN** a lookup result holds `pmid` values in its results and a `pmids` list in a nested record
- **THEN** each numeric value counts, and a value that is not numeric does not count

#### Scenario: The echo of a request does not count

- **GIVEN** a `resolve_citation` result whose `input` and `normalized` records hold the PMID `99999999`, and whose source records hold `12345678`
- **WHEN** the lookup records its PMIDs
- **THEN** the record holds `12345678`, and it does not hold `99999999`

#### Scenario: A PMID past the excerpt of a cut result counts

- **GIVEN** a lookup result that the loop cut to an excerpt
- **WHEN** the loop folds the record of the call
- **THEN** the record holds each PMID of the whole result, also a PMID past the excerpt

### Requirement: The PMID record survives a replay

The PMID record of a lookup MUST be a call record of the loop, not a side effect of the body of the tool. The loop MUST fold each record into the set of the run agent after each round, on the first run and on each replay. The set MUST hold the records of the turn that submits. A lookup of an earlier turn of the run agent does not count, because its call record is not stored. A lookup that keeps its own call record MUST NOT get the PMID record, and the wrap MUST throw for it.

#### Scenario: A replay folds the PMIDs again

- **GIVEN** a turn of the run agent that made a `pubmed` lookup, then an accepted submission that cites a PMID of that lookup, and then stopped
- **WHEN** the turn recovers
- **THEN** the lookup gives its result from its checkpoint, and its body does not run again
- **AND** the synthesis outcome is `produced`

#### Scenario: A lookup with its own call record

- **WHEN** the PMID record wraps a lookup that already folds its own call record
- **THEN** the wrap throws an error that names the lookup

### Requirement: The submit of the run agent checks a synthesis and does not end the turn

The `submit` of the run agent MUST check the payload against `RunSynthesisSchema` and the semantic checks: the `stepId` references, the theme-to-finding references, the `keyReferences` that a finding cites, numeric PMIDs, and PMIDs that a lookup returned. It gives back the accepted synthesis or the issues. It MUST NOT end the turn. The run agent has no separate validation tool.

#### Scenario: A refused synthesis is repaired

- **WHEN** `submit` gives back issues
- **THEN** the run agent corrects the fields at the cited paths and submits again

### Requirement: The host stamps the run id of a synthesis

The model MUST NOT give the `runId` of a synthesis. The input schema of the run agent's `submit` carries no `runId`, and the host stamps the id of the run of the run agent on the accepted synthesis.

#### Scenario: A synthesis carries the id of its run

- **WHEN** the run agent submits an accepted synthesis
- **THEN** the stored synthesis carries the `runId` of the run, and the model never typed it

### Requirement: The synthesis outcome is the last accepted submission

The outcome of the synthesis turn MUST be the last accepted `submit` of the turn. With none, a `report` gives a non-fatal skip. With neither, one salvage request follows, and only `submit` and `report` can run in it. When the salvage also gives no outcome, the outcome MUST be `failed`, and the run fails loudly.

#### Scenario: Blocker is a non-fatal skip

- **WHEN** the run agent calls `report` and makes no accepted submission
- **THEN** the run records the outcome `skipped_blocker` with the reason, and the run ends `completed`

#### Scenario: A lookup in the salvage does not run

- **GIVEN** a synthesis turn that ended on prose with no accepted synthesis
- **WHEN** the run agent calls `pubmed` in the salvage request
- **THEN** the call gets an error result that names `submit` and `report` as the tools that can run, and the lookup does not run

#### Scenario: No outcome fails the run

- **WHEN** the synthesis turn and its salvage both end with no outcome
- **THEN** the run records the outcome `failed`, and the run ends `failed`

### Requirement: The submit of the run agent checks a method reference against the methods of the run

The synthesis MUST have an optional `methodReferences` field. Each entry gives a step id and the citation key of a source as `doi:<doi>` or `pmid:<id>`. It also gives a short citation, and the method that the source supports. The stored plan of the run and the template rows of the artifacts of each completed step give the methods, and the claim views of the plan give the sources. The `run.steps.ended` item MUST list the bounded method sources of each step with their citation keys, and the count of the tail. The `data-run-synthesis` part MUST carry the method references.

The `submit` of the run agent MUST refuse a method reference whose step has no method source, or whose key the methods of that step do not list. The check MUST compare a DOI key in lower case. It MUST read each source of the step, also a source past the bound of the item. It MUST read the methods of the run and not the lookups.

#### Scenario: A method reference with no lookup

- **GIVEN** a step whose grounding cites a claim view with the DOI `10.1186/s13059-014-0550-8`
- **WHEN** the run agent submits a method reference to `doi:10.1186/S13059-014-0550-8` for that step with no lookup
- **THEN** `submit` accepts the reference, and `synthesis.json` keeps it

#### Scenario: A lookup PMID is not a method source

- **GIVEN** a lookup of the run that returned the PMID `12345678`
- **WHEN** the run agent submits a method reference to `pmid:12345678` for a step whose methods do not list it
- **THEN** `submit` refuses the reference at its `source` path

#### Scenario: A step with no method source

- **WHEN** the run agent submits a method reference for a step with no method source
- **THEN** `submit` refuses the reference at its `stepId` path

### Requirement: The submit of the run agent keeps the synthesis

An accepted `submit` of the run agent MUST persist `synthesis.json` to the run directory, index the synthesis vector, and emit a `data-run-synthesis` part. It MUST send the outcome `produced` to the run workflow.

#### Scenario: Happy-path deliverables

- **WHEN** the run agent calls `submit` with a payload that passes validation
- **THEN** the run directory holds `synthesis.json`, and the run emits a `data-run-synthesis` part

### Requirement: The synthesis can hold one line about the analysis

The synthesis that the run agent submits MUST take one optional line that says what the whole analysis is about: its goal, with its strongest finding. A run that only looks at a file gives no line, thus the line of an earlier run stays. The harness MUST keep the line on the row of the run with the outcome of the synthesis. A line that is empty or longer than 100 characters MUST count as no line, and it MUST NOT refuse the synthesis.

#### Scenario: A synthesis with a line

- **WHEN** the run agent submits a synthesis with the line `Interferon response of treated fibroblasts`
- **THEN** the row of the run holds this line

#### Scenario: A line that is too long

- **WHEN** the run agent submits a synthesis with a line of 101 characters
- **THEN** the synthesis is accepted, and the row of the run holds no line

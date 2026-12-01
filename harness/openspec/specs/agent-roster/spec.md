# agent-roster Specification

## Purpose

Define the sandbox-agent roster — the step agents the harness loop drives, and
the planner-facing catalog the planner routes against.
`SANDBOX_AGENT_META` (`src/agents/sandbox/index.ts`) is the single source of
truth: a record mapping each agent id to its `AgentMeta`
(`src/agents/sandbox/types.ts`). `KNOWN_AGENT_IDS` is its key set; the
planner-facing `PLANNABLE_AGENT_CATALOG` (`src/agents/sandbox-catalog.ts`) is a
projection that filters out the agents the planner must never assign.

The roster holds two plannable step agents, `analyst` and `drug-analyst`, and the
data profiler. The line between the two step agents follows their tool sets: the
drug, safety, and trial lookups belong to the drug analyst only. An agent
advertises itself to the planner through a short `description`. There is no
`report-renderer` agent: a report page renders in-process in
`src/report-render/`, not in a sandbox agent.

## Requirements

### Requirement: The resolved agent catalog is the single source of truth

The executors of a plan, of a run and of an ad hoc step MUST come from the
resolution of the `AgentCatalog` (refer to the `agent-catalog` capability). The
harness MUST define the built-in agents in code, each with an id, a name, a
role, a description, a prompt and its default attachments. A built-in executor
can set `defaultMaxSteps`. The data profiler is a built-in agent of the role
`profiler`. It MUST NOT be an executor.

#### Scenario: The catalog holds the profiler and the two step agents

- **WHEN** the built-in sandbox agent definitions are inspected
- **THEN** they are exactly `data-profiler`, `analyst` and `drug-analyst`
- **AND** the executors among them are exactly `analyst` and `drug-analyst`

#### Scenario: AgentMeta carries a description and no capability list

- **WHEN** the type of a built-in executor definition is inspected
- **THEN** it has a `description` field and no `capabilities` or `suitableFor` field

#### Scenario: The data profiler is not an executor

- **WHEN** a catalog with no entries resolves
- **THEN** `data-profiler` has the role `profiler`, and the resolved executors do not hold it

### Requirement: The plannable catalog excludes non-plannable agents

The planner catalog MUST hold `{ id, description, liveSources }` for each enabled
executor of the resolved catalog, and no agent of another role. The plan step
`agent` field MUST accept only an id of the planner catalog. Thus the planner
can assign only an enabled executor.

#### Scenario: The plannable catalog holds the two step agents

- **WHEN** a catalog with no entries resolves
- **THEN** the planner catalog contains exactly the entries of `analyst` and `drug-analyst`

#### Scenario: Infrastructure agents are flagged non-plannable

- **WHEN** the planner catalog is built
- **THEN** `data-profiler` is in neither the planner catalog nor the accepted ids of the plan `agent` field

#### Scenario: Agents of other roles are not plannable

- **WHEN** the planner catalog is built
- **THEN** it holds none of `inflexa`, `reporter` and `data-profiler`

### Requirement: The plannable catalog names the live lookups of each agent

The `liveSources` of an executor MUST name the outside service of each connector
in its resolved attachments. The planner reads a live lookup as a database that
a step queries at run time, thus the step needs no staged copy of it. Each
connector MUST declare the name of its outside service. A connector that
queries no public database declares none.

#### Scenario: A database that no store stages is a live lookup

- **WHEN** the planner catalog lists the analyst and the drug analyst with their default connectors
- **THEN** the line of the analyst names `gnomAD`, `HumanBase tissue networks`, and `MyGene.info`
- **AND** the line of the drug analyst names `ChEMBL` and `FAERS`

#### Scenario: A tool that queries no public database adds no live lookup

- **WHEN** an executor attaches a connector that declares no outside service
- **THEN** that connector adds no name to the live lookups of the executor

#### Scenario: A removed connector removes its live lookup

- **GIVEN** a `builtin` entry for `analyst` that removes the `gnomad` connector
- **WHEN** the planner catalog lists the analyst
- **THEN** the line of the analyst does not name `gnomAD`

### Requirement: Dual-format output convention

A step agent MUST emit a result in its native format and in a generic tabular format. Thus a later step reads a
standard input, and it does not know the source modality.

#### Scenario: The analyst emits native and generic outputs

- **WHEN** `analyst` completes a differential-expression step on single-cell data
- **THEN** it saves the updated AnnData (`.h5ad`) with the DE results in `.uns`
- **AND** it saves a CSV with the gene names, log2FC, p-values, and adjusted p-values
- **AND** a later enrichment step can read either file

### Requirement: The analyst takes each analysis of data

The roster MUST define `analyst`, a plannable step agent for each analysis of data: the omics modalities, the
derived results (gene lists, scores, networks), statistical models of outcomes, genetic variants, and the
preparation of viewer assets. Its prompt MUST state what makes a result valid, and its skills MUST hold the
methods of each domain. It MUST hold every analysis skill.

#### Scenario: The analyst holds the skills of each analysis domain

- **WHEN** the meta of `analyst` is inspected
- **THEN** its `skills` include `bulk-transcriptomics`, `single-cell`, `enrichment`, `statistical-modeling`, `genomic-variants`, `mdv-preparation`, and `shared/omics-general`

#### Scenario: The analyst prepares an MDV asset

- **WHEN** a step asks for a dataset prepared for the Multi-Dimensional Viewer
- **THEN** the step runs on `analyst`
- **AND** the `mdv-preparation` skill gives the workflow and the validation of the asset

### Requirement: The drug analyst takes the work on compounds and exposure

The roster MUST define `drug-analyst`, a plannable step agent for compound structures, pharmacokinetics and
pharmacodynamics, clinical response, translational safety, and drug repurposing. It MUST hold the lookups of
compounds, targets, adverse events, trials, and approvals. Its prompt MUST ask for a source for each claim from a
lookup.

#### Scenario: The drug analyst holds the drug lookups

- **WHEN** the meta of `drug-analyst` is inspected
- **THEN** its `tools` include `chembl`, `pubchem`, `opentargets`, `searchFaers`, and `searchClinicalTrials`
- **AND** its `skills` include `cheminformatics`, `pkpd-clinical-response`, `translational-safety`, and `drug-repurposing`

#### Scenario: The analyst holds no drug lookup

- **WHEN** the meta of `analyst` is inspected
- **THEN** its `tools` include none of `chembl`, `pubchem`, `searchFaers`, `searchClinicalTrials`, and `searchRegulatoryApprovals`

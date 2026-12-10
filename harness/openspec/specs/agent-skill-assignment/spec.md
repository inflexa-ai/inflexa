# agent-skill-assignment Specification

## Purpose

Define how sandbox agents declare and consume **skills** — the runtime
knowledge packs (method decision trees, per-package API references, worked
examples) the harness loads at analysis time. The model has one invariant:
each agent's `AgentMeta.skills` array is the *single* source of which packs that
agent may read. There is no central omics-type→skill map and no build-time
indexing step; adding a pack and naming it in an agent's `meta.skills` is the
whole wiring. Packs live as directories under the root `skills/` tree, read at
runtime through the injected `skillsDir` (so the same content serves the OSS host
and a managed deployment).

Agents reach their declared packs through two leaf tools — `skill_search`
(keyword/substring match) and `skill_read` — built by `createSkillTools` in
`tools/sandbox/skills.ts` and confined to the agent's own allowlist. The search
is a bounded text scan, not a vector/embedding/BM25 index: a per-agent skill set
is a handful of directories, so a cheap scan is enough to route the agent to the
right reference. There is no `resolveSkillPaths`, `createWorkspaceForStep`,
`StepMetadata`, or BM25 indexing — skills are not "injected into a workspace";
they are read on demand, file by file, within the declared allowlist.

## Requirements

### Requirement: Per-agent skill declaration with no central map

The skills of an agent MUST be its resolved `skills` attachments (refer to the
`agent-catalog` capability). A built-in agent MUST declare its default skills in
code. A custom agent MUST name its skills in its definition. The system MUST NOT
keep a central map of omics types, or of any other dimension, to skills. Each
skill name MUST be a skill id of the `SkillStore`.

#### Scenario: Agent meta declares its packs

- **WHEN** the built-in definition of `drug-analyst` is inspected
- **THEN** its default skills are skill ids of the built-in skills

#### Scenario: Adding a pack requires no loader changes

- **GIVEN** a new built-in pack `omics-spatial`
- **WHEN** a developer adds `"omics-spatial"` to the default skills of one built-in agent
- **THEN** no other file changes for that agent to reach the pack
- **AND** no central type-to-skill table is touched

#### Scenario: An agent that needs no domain guidance declares an empty list

- **WHEN** the `data-profiler` agent is defined
- **THEN** its skills list is `[]`
- **AND** each call of its skill tools returns the `no_skills` data variant

#### Scenario: A user attaches a skill to a built-in agent

- **GIVEN** a `builtin` entry for `analyst` whose `add.skills` names `lab-protocols`
- **WHEN** the catalog resolves
- **THEN** `analyst` can read `lab-protocols` through the skill tools

### Requirement: The chat agent attaches the creator skills in each host

The built-in chat agent `inflexa` MUST declare `skill-creator` and `template-creator` in its default skills. The harness gives the defaults, thus the chat agent of each host gets the two skills, and a host adds no skill to a built-in agent. The text of each creator skill MUST NOT name a host, a command of a host, a draft, or a publish step.

#### Scenario: A host reads the defaults of the chat agent

- **WHEN** a host reads the default skills of `inflexa` from `BUILTIN_AGENT_INFO`
- **THEN** the list holds `skill-creator` and `template-creator`

### Requirement: omics-general is declared by every built-in executor

Each built-in executor MUST include `"omics-general"` in its default skills, so
the cross-cutting guidance (AnnData conventions, Python-first patterns,
data-format detection) is available in each analysis run.

#### Scenario: A modality agent declares the shared pack

- **WHEN** the built-in definition of `analyst` is inspected
- **THEN** its default skills contain `"bulk-transcriptomics"` and `"omics-general"`

### Requirement: Skill pack inventory

The `skills/` tree MUST contain the agent-specific packs, the `mdv-preparation`
pack, and the shared `omics-general` pack.

The `report-html`, `report-pdf`, and `report-pptx` packs are REMOVED: no agent
declares them. The report path renders in-process in `src/report-render/`, and
it reads no skill pack.

#### Scenario: The inventory matches the agent roster

- **WHEN** the `skills/` tree is listed
- **THEN** the 19 agent-specific packs exist: `bulk-transcriptomics`, `single-cell`, `multimodal-single-cell`, `spatial-omics`, `proteomics`, `metabolomics`, `genomic-variants`, `dna-methylation`, `chromatin-regulation`, `microbiome`, `enrichment`, `network-regulatory`, `statistical-modeling`, `multi-omics-integration`, `cheminformatics`, `drug-repurposing`, `immune-profiling`, `pkpd-clinical-response`, `translational-safety`
- **AND** the shared pack `omics-general` exists
- **AND** none of `report-html`, `report-pdf`, and `report-pptx` exists

### Requirement: SKILL.md format

Each `SKILL.md` MUST begin with YAML frontmatter that holds `name` and
`description`, and the format MUST obey the Agent Skills standard. The `name`
MUST equal the directory name of the pack. Other fields, for example `version`
and `tags`, MUST go under `metadata`. The markdown body of a built-in pack MUST
contain a method-selection decision tree and a domain-specific "Do NOT" section.
It MUST point into the `references/` files of the pack.

#### Scenario: Manifest frontmatter is well-formed

- **GIVEN** `skills/bulk-transcriptomics/SKILL.md`
- **WHEN** the file is parsed as YAML
- **THEN** the frontmatter has `name: bulk-transcriptomics` and a non-empty `description`
- **AND** `version` and `tags` are under `metadata`

#### Scenario: Body carries a decision tree and anti-patterns

- **WHEN** a pack's `SKILL.md` body is read
- **THEN** it contains a method-selection decision tree, for example raw counts and two conditions → PyDESeq2, and pre-normalized data → limma
- **AND** it contains a "Do NOT" section listing domain failure modes, for example "Do NOT run DESeq2 on TPM/FPKM data — it requires raw counts"
- **AND** it references files in `references/` for API detail

### Requirement: Per-package reference files

A pack's `references/` directory SHALL hold one file per package, each carrying
that package's key usage patterns, constructor/function signatures, and known
gotchas. Reference files SHALL NOT bundle multiple packages into one document.

#### Scenario: One file per package

- **WHEN** `skills/single-cell/references/` is listed
- **THEN** each file covers a single package (e.g. `scanpy-api.md`, `scvi-tools-api.md`)
- **AND** no file combines multiple packages

### Requirement: Agents reach skills via skill_search and skill_read

The harness MUST give each agent of each role the tools `skill_search` and
`skill_read`. The two tools use the `SkillStore` and the resolved skills of the agent.
Both tools MUST be confined to those skills, and an agent MUST NOT read a skill
that it does not attach. `skill_search` MUST match keywords as substrings over
the text files of the attached skills, with no vector, embedding or BM25 index.
It MUST return matches as `{ skill, path, line, snippet, score }`. `skill_read`
MUST return the content of a named file, and `SKILL.md` when the call names no
file. Both tools MUST return the expected outcomes (no skills, an undeclared
skill, a missing path, no matches) as data variants, and they MUST NOT throw.

#### Scenario: Search is confined to declared packs

- **GIVEN** an agent whose resolved skills are `["cheminformatics", "omics-general"]`
- **WHEN** `skill_search` runs a query
- **THEN** only files of `cheminformatics` and `omics-general` are scanned
- **AND** matches carry the pack name, in-pack relative path, line number, and a snippet

#### Scenario: Reading an undeclared pack returns a data variant

- **WHEN** `skill_read` is called with a `skill` that the agent does not attach
- **THEN** it returns `{ status: "skill_not_declared" }` rather than throwing

#### Scenario: No matches returns a data variant

- **WHEN** `skill_search` finds no matching text
- **THEN** it returns `{ status: "no_matches" }` rather than throwing or returning an error result

### Requirement: Per-file read cap

`skill_search` SHALL skip any file larger than 512 KiB, and `skill_read` SHALL
truncate content at 512 KiB and report the truncation (a `truncated` variant with
the original `totalSize`). This keeps a scan over a deep reference tree cheap and
context-safe.

#### Scenario: Oversized file is truncated on read

- **GIVEN** a declared-pack file larger than 512 KiB
- **WHEN** `skill_read` reads it
- **THEN** it returns at most 512 KiB of content with a `truncated` status and the original total size

### Requirement: A prompt summary matches the packs of its roster

A sandbox agent prompt MUST NOT claim an API reference that no pack of its
roster holds. If a pack names a package or a function as unavailable, the prompt MUST NOT
recommend it without the caveat of the pack. It MUST NOT put work in scope that a pack of its roster puts out of
scope. In each conflict, the pack is the ground truth.

#### Scenario: A reference claim resolves to a pack file

- **WHEN** a prompt names an API reference topic for one of its packs
- **THEN** a reference file for that topic exists in that pack

#### Scenario: An unavailable tool keeps its caveat

- **GIVEN** a pack that names a package or a function as unavailable
- **WHEN** the prompt of an agent with that pack mentions it
- **THEN** the prompt carries the caveat of the pack, or it does not mention
  the item

#### Scenario: The prompt scope follows the pack scope

- **GIVEN** a pack that puts a task out of scope
- **WHEN** the prompt of an agent with that pack describes its capabilities
- **THEN** the prompt does not present that task as in scope

### Requirement: Built-in skill packs are directories one level deep

The built-in skill packs MUST be directories under the root `skills/` tree, one
level deep. Each pack MUST contain a `SKILL.md` manifest. A pack can contain a
`references/` subdirectory of per-package API reference files. The harness MUST
read each pack through the `SkillStore` of the catalog (refer to the
`skill-store` capability).

#### Scenario: An agent-specific pack has a manifest and references

- **GIVEN** the pack `bulk-transcriptomics`
- **WHEN** its directory is listed
- **THEN** `skills/bulk-transcriptomics/SKILL.md` exists
- **AND** `skills/bulk-transcriptomics/references/` holds per-package API files

#### Scenario: The shared pack is one level deep

- **WHEN** the shared pack is located
- **THEN** `skills/omics-general/SKILL.md` exists, and `skills/shared/` does not exist

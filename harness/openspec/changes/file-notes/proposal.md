# Proposal

## Why

The data profile asks an agent for much that nothing reads, for the same thing in two fields, and for facts that the host already holds. A step answers a different form for its output files, and the harness drops half of it. On the base, the text that a planner reads gives no path of a sample sheet, and an `.h5ad` or `.rds` result of a step never gets a description.

## What Changes

- **One note.** An agent says the same thing about files in a profile and in a step: a target (a file, a dataset, or a group), a description, a kind from one closed list, and a warning only when something can mislead a reader.
- **BREAKING: the stored profile has a new shape.** It holds items (the facts of the host, and the note of an agent or none) and one overview (the summary, the organism, and what varies with where it shows). These fields go: `domain`, `subtype`, `tissue`, `cellType`, `condition`, `experimentalDesign`, `accessions`, `caveats`, `role`, `category`, `categoryLabel`, `categoryReason`, `memberRepresents`, `reason`, `treatmentReason`, `reconciliations`, `checked`, `checkedAgainst`, `nestsUnder`, `probes`, the categories of a dimension, the recipe as a separate list, and the source `user-context` of an organism.
- **BREAKING: the older eras of the record go** (`kinds`, `axes`, `files`, `coverage`, `qualityAssessment`). A migration clears each stored profile, and the next trigger makes a new one.
- **Facts come from the host.** The host reads the values of a column that shows a variation, thus the agent names the column and states no value.
- **Only the model starts a sandbox.** The body of a profile acquires no lease. A header that the host cannot read says so, and the agent decides.
- **A step describes what a reader will open:** its deliverables and the data that a later step or a person needs. Equal files get one note as a group. No format is out: an `.h5ad` or an `.rds` with a note is in the default search.
- The profile takes no user context, and its notes hold only what the files of the drive show.

## Capabilities

### New Capabilities

- `file-notes`: what an agent says about files, for a profile and for a step: the targets, the closed list of kinds, the note, and how a target resolves to files.

### Modified Capabilities

- `data-profile-init`: the submission, the stored record, the orientation, the inspect tool, the index rows, and the sandbox of a profile.
- `data-profile-rerun`: the absorb replays the targets of the stored items, and no recipe.
- `data-profile-observation`: the body reports no start of a sandbox, because only the agent starts one.
- `index-root-data-profile`: an item with no note in place of `described: false`.
- `harness-sandbox-agents`: the follow-up request of a step asks for notes, and it covers no file by force.
- `input-scan-manifest`: the menu speaks of the targets of a note, and not of operations.
- `cortex-state-layer`: the row of an analysis holds the whole stored profile in its new shape.
- `project-file-index`: a note takes a file out of the raw tier, and the note of a group is one row.

## Impact

- Harness: `contracts/data-profile.ts`, `contracts/profile-vocabulary.ts` (goes), `schemas/`, `tasks/data-profile*`, `tasks/index-root-*`, `app/data-profile-*`, `tools/research/inspect-data-profile.ts`, `execution/artifact-metadata.ts`, `execution/post-step-pipeline.ts`, `state/`, one migration.
- The consumers outside this repository, read in their code on 2026-12-22:
  - The local GUI and the cloud GUI each parse the answer that holds the stored profile. The local one requires `summary`, `groups[].memberRepresents`, and `dimensions[].scope`. The cloud one requires `summary`. No screen shows a profile from this release on, thus both remove their parser in the same release, and this change keeps no field for them.
  - The cloud host spreads the stored result into its own answer, and it reads no field.
  - The CLI types the answer of its server with the stored result, and it reads only the count of the files.
- `evals/`: the fixtures of a profile take the new shape.

## MODIFIED Requirements

### Requirement: prov commands fail on an ambiguous analysis reference

The prov command group's analysis resolution SHALL treat a name/slug reference
that matches several analyses as ambiguous: it SHALL fail listing each matching
analysis's id, name, human-readable local creation time (the same formatting
the analyses listing uses), and the anchor folder's last-known path, so the
user recognizes and re-runs against an exact id, rather than silently
selecting the newest. A candidate whose anchor row is missing (a normal
local-state desync) SHALL render a placeholder for the path, never fail. An
exact-id reference SHALL resolve unambiguously (an id is unique by
construction), and a reference matching exactly one analysis SHALL resolve to
it. This governs the analysis-ref prov actions (`prov lineage`, `prov run`,
`prov export`, `prov verify`); `prov verify-file` takes a file path, not an analysis
reference, and is unaffected.

#### Scenario: An ambiguous analysis name lists the candidates

- **WHEN** `inflexa prov lineage a1 <ref>` is run and three analyses share the name/slug "a1"
- **THEN** the command fails listing each analysis's id, name, local creation time, and anchor folder path, and resolves none of them

#### Scenario: A candidate with a deleted anchor still lists

- **WHEN** one ambiguous candidate's anchor row no longer exists in the database
- **THEN** that candidate's line renders with a path placeholder and the listing still shows every candidate

#### Scenario: An exact id resolves unambiguously

- **WHEN** `inflexa prov lineage <exact-analysis-id> <ref>` is run and that id exists
- **THEN** it resolves to that analysis even when other analyses share its name

#### Scenario: A unique name still resolves

- **WHEN** `inflexa prov export my-unique-analysis` is run and exactly one analysis has that name
- **THEN** it resolves to that analysis with no ambiguity failure

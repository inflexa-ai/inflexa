## MODIFIED Requirements

### Requirement: Plan intake is the protocol replay surface

Plan intake — loading an analysis plan from a user-supplied JSON file — SHALL be the
protocol **replay** surface: the conversation-agent planner is the primary plan
author, and hand-authoring a plan file is a supported dev workflow, not the product
path. The intake module SHALL carry a comment block stating this standing contract and
its remaining evolution: a deliberate `plan export` command (the inverse
of intake, with canonical serialization and source-plan lineage) is a named follow-up
change. Validation and persistence gates are unchanged: intake validates exactly as
the harness's own launch does and persists through the harness state layer under the
deterministic content-derived id.

#### Scenario: The standing contract is marked in code

- **WHEN** the plan-intake module is inspected
- **THEN** it carries a comment block naming intake as the replay surface, the planner as the primary author, and `plan export` as the named follow-up

#### Scenario: Replay of an unchanged protocol is idempotent

- **WHEN** the same plan file is replayed for the same analysis while a run for it is active
- **THEN** the derived id matches and the invocation attaches to the existing run rather than double-launching

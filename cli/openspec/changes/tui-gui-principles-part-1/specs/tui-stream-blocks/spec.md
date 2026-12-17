# tui-stream-blocks delta

## ADDED Requirements

### Requirement: Compact tool status and per-turn completed tool disclosure

Within an assistant turn, non-agent tool calls MUST render through one compact status block: one live line while running, one collapsed disclosure (`Ran N tools`) once completed, and any `error`, `denied`, or `backgrounded` call surfaced visibly even while collapsed.

#### Scenario: Completed tool calls collapse into one disclosure per turn

- **GIVEN** an assistant turn with 3 completed `ok` tool calls
- **WHEN** `MessageBlock` renders the turn
- **THEN** it shows one collapsed disclosure line (`Ran 3 tools`) rather than three separate tool blocks, and clicking the disclosure reveals all three calls

#### Scenario: Failed or denied tool call stays visible when collapsed

- **GIVEN** an assistant turn with 2 `ok` calls and 1 `error` call
- **WHEN** `MessageBlock` renders the turn in its default collapsed state
- **THEN** the failed call remains visibly surfaced beside the disclosure

### Requirement: Plan card renders compact actions without an ASCII DAG

`PlanCardBlock` MUST NOT render an ASCII dependency graph (`planToDag`). It MUST render a compact card with the plan title, step count, open/template counts when present, a grounding note only when steps are flagged, and direct actions (`View plan`, `Run plan` / `Open run`).

#### Scenario: Plan card opens plan detail and never draws a DAG

- **GIVEN** a multi-step plan with dependencies
- **WHEN** `PlanCardBlock` renders at any terminal width
- **THEN** it renders the compact plan card with `View plan` and never renders box-drawing DAG graph art

### Requirement: Run card and openable card support direct open and reference actions

`RunCardBlock` MUST offer a direct `Open run` action that opens that exact `runId` in the detail pane. `OpenableCardBlock` MUST offer a `@` reference action per file row that appends `@<path>` to the composer draft without discarding unsent text.

#### Scenario: Clicking Open run on a run card opens that run in the detail pane

- **GIVEN** a transcript containing a `RunCardBlock` for `run-42`
- **WHEN** the user activates `Open run` on the card
- **THEN** the detail pane opens directly on `run-42`

## REMOVED Requirements

### Requirement: The compaction block shows the progress and the divider

**Reason**: Internal compaction operations stay quiet and are not rendered in the chat transcript.

# harness-working-memory Specification Delta

## REMOVED Requirements

### Requirement: Working memory is a structured, analysis-scoped store with four sections
**Reason**: Replaced by the append-only analysis memory log and `MemoryPort` in the `memory-module` capability.
**Migration**: Use `MemoryPort` (`write`, `readTurn`, `recall`, `readView`) via `createPostgresMemory` or `CoreRuntime.memory`.

### Requirement: Section updates are isolated
**Reason**: Replaced by append-only typed entries and links in `memory-module`; entries are never mutated in place.
**Migration**: Append a new entry carrying `supersedes`, `refines`, `drops`, or `answers` links via `MemoryPort.write`.

### Requirement: The agent maintains working memory through one section-addressable tool
**Reason**: Replaced by `remember` and `recall_memory` tools in `memory-module`.
**Migration**: Call `remember` to record analysis entries or user preferences and `recall_memory` to query older entries.

### Requirement: Every section is bounded at write time and an over-cap write is rejected
**Reason**: Replaced by append-only storage with bounded turn cards, unseen deltas, and relevance recall in `memory-module`.
**Migration**: Entries are stored append-only without the 300-character or fixed section-count caps; turn reads stay bounded by card and delta projection.

### Requirement: Working memory renders only what exists
**Reason**: Replaced by `memory-card` and `memory-delta` context records from `MemoryPort.readTurn` in `memory-module` and `chat-turn`.
**Migration**: Chat turns inject the card on fresh views and unseen deltas on subsequent turns.

### Requirement: Hypotheses live in working memory, not a separate workflow
**Reason**: Hypotheses now live as `hypothesis` entries in the append-only analysis memory log of `memory-module`.
**Migration**: Record and resolve hypotheses as `hypothesis` entries with `answers`, `drops`, `supports`, or `refutes` links via `remember`.

### Requirement: The memory tool is quiet
**Reason**: Replaced by the quiet `remember` and `recall_memory` tools in `memory-module`.
**Migration**: `remember` and `recall_memory` declare `quiet: true` under `memory-module`.

## MODIFIED Requirements

### Requirement: A step seed carries a frozen read-only copy of the goal and the constraints

The seed of each sandbox step MUST carry a copy of the active goal chain and active constraints read from `MemoryPort` for its analysis. Each constraint MUST show its origin, `user` (for a `person` author) or `agent`. The copy MUST NOT hold a hypothesis, a finding, or an entry id.

The harness MUST read analysis memory at the dispatch of each step, inside the checkpointed step that composes the seed. It MUST NOT read it one time for each run. Thus a memory edit during a run reaches each step that the scheduler dispatches after the edit. Two steps of one run can thus carry different memory states. A replay of the seed step MUST give the recorded seed, and it MUST NOT read memory again.

The copy is read only. The step agent gets no tool that reads or writes memory.

The copy MUST show under the heading `## Analysis memory (read only)`. This heading is different from the heading of the constraints of the plan step. The section MUST tell the agent that the entries come from the memory of the analysis. It MUST tell the agent to obey a constraint from the user, and to use a constraint from the agent as context.

The section MUST clamp the goal and each constraint text and bound the rendered constraints count. An analysis with no active goal and no active constraints MUST give no section.

If the memory read fails, the seed step MUST compose the seed without the section, and it MUST log a warning that names the analysis and the step. A failed memory read MUST NOT stop the dispatch of the step.

#### Scenario: A step seed shows the goal and the constraints with their origin

- **GIVEN** an analysis whose memory holds an active goal, a constraint authored by a person, a constraint authored by an agent, a hypothesis, and a finding
- **WHEN** the parent workflow dispatches a step of that analysis
- **THEN** the seed holds the section `## Analysis memory (read only)` with the goal and the two constraints
- **AND** each constraint shows its origin (`user` or `agent`)
- **AND** the seed holds no hypothesis and no finding

#### Scenario: An empty memory gives no section

- **GIVEN** an analysis with no memory entries
- **WHEN** the parent workflow dispatches a step of that analysis
- **THEN** the seed holds no analysis-memory section

#### Scenario: A later step sees an edit made during the run

- **GIVEN** a run whose first step started with active constraint `A`
- **AND** the conversation agent then writes constraint `B` superseding `A`
- **WHEN** the parent workflow dispatches a second step of the same run
- **THEN** the seed of the second step holds `B` and not `A`
- **AND** the seed of the first step stays as DBOS recorded it

#### Scenario: A replay gives the recorded seed

- **GIVEN** a seed step that DBOS recorded
- **WHEN** DBOS replays the parent workflow
- **THEN** the step gets the recorded seed, byte for byte
- **AND** the harness does not read memory for that step

#### Scenario: A failed memory read leaves the section out

- **GIVEN** a memory read that returns an error
- **WHEN** the parent workflow composes the seed of a step
- **THEN** the seed has no memory section, and the step is dispatched
- **AND** the log records a warning that names the analysis and the step

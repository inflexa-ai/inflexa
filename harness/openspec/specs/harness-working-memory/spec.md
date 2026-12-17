# harness-working-memory Specification

## Purpose

Working memory is the harness's structured, analysis-scoped interpretive store — the durable layer that survives token-window eviction. It is one `cortex_working_memory` row per analysis: a single JSONB `data` object with four sections. `goal`, `constraints`, and `hypotheses` are analysis-flat; `findings` is run-scoped, keyed by `runId`, so a conclusion stays attributable to the run that produced it. There is deliberately no `context` section — analysis context lives in `cortex_analysis_state.context` and is injected separately at chat-route message assembly.

The store (`createWorkingMemory(pool)`) exposes three methods: `load` reads the structured shape (returning the empty shape, with no lazy insert, when no row exists), `updateSection` performs a section-addressable read-modify-write under a per-analysis advisory lock, and `render` serializes the document to Markdown. Keeping the canonical form structured and serializing to Markdown only at injection time lets an agent amend one section without resubmitting the whole document, and means the rendered text is regenerated each turn rather than persisted.

The agent maintains working memory through a single section-addressable tool, `update_working_memory`. Every list section — `constraint`, `hypothesis`, AND `finding` — accepts `add`/`revise`/`retire` operations addressing an entry by the short id printed in the rendered document; `goal` is set whole. Adding a finding requires the `runId` it belongs to; revising or retiring one addresses it by its own id, so the agent never has to re-cite the run. The rendered Markdown is injected as a `user` message in the window tail (alongside analysis context), not as a system message, so the cached system/history prefix stays byte-stable turn-to-turn.

**Working memory is re-injected, in full, on every turn** — so every stored character is re-paid for the life of the analysis. That is what makes every section bounded at write time (`WORKING_MEMORY_LIMITS`), why an over-cap write is *rejected* rather than truncated, and why every section supports retire as well as add: memory must be able to shrink. It also fixes what memory may hold — a finding cites the `runId` that produced it and never the run's contents, which stay retrievable via `inspect_run`. There is deliberately **no** read tool: the rendered document is already in the window, so a tool to fetch it would only re-pay for what the agent can already see.

Hypothesis tracking is part of working memory, not a separate capability. The `hypotheses` section is the only home for hypotheses; the harness ships no separate hypothesis-exploration workflow or store. An agent records, refines, and prunes hypotheses conversationally — grounding them with bio-lookup tools, workspace search, and `inspectRun` — and writes each version back through `update_working_memory`. Because the section is analysis-flat, hypotheses persist across runs and conversation threads within the analysis.

## Requirements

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

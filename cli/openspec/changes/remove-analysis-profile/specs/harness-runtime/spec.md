# Spec Delta

## MODIFIED Requirements

### Requirement: The embedding imports through the harness barrel

Cli code SHALL import harness symbols only from the `@inflexa-ai/harness` barrel. The
barrel SHALL be extended (additive exports only) with the embedder runtime surface the
cli consumes: DBOS lifecycle (`launchDbos`, `shutdownDbos`, `DbosConfig`),
the deps of the data profile of an index root,
the sandbox client factory and its config types, the workspace
filesystem factory, the run-engine surface: sandbox-step and
execute-analysis registration (with dep/input/result and agent-build context types),
the sandbox agent catalog factory, plan schema and validation (`AnalysisPlanSchema`,
`validatePlan`), plan persistence (`upsertPlan`, `loadPlan`), run
state (insert/query/update run rows, step-execution queries, the dedup-collision
error), the run launcher, and the scheduled-workflow registration functions; the
provider error surface (`ProviderError`, `toProviderError`); and the conversation
surface: the composition root and its dep types (`assembleCoreRuntime`, the
`CoreRuntimeDeps` family), the thread-agent resolution surface (`ThreadAgentResolver`,
`UnregisteredThreadType`, the `ThreadType` vocabulary), the chat-turn preparation and
persistence functions with their types (`prepareChatTurn`, the thread store/history
factories, `StoredMessage`), the history display readers (`contentToCortexMessages`,
`createCardResolver`), the streaming-chat provider wrapper (`createStreamingChat`) and
`AgentChat`, the pass-through run step (`passthroughStep`), the ephemeral pre-launch
sweep (`sweepEphemeralWorkflows`), the unavailable preview publisher, the
`contracts/` chat-event and chat-part types, and the tool-call-detail authoring
aids (`DETAIL_MAX_LENGTH`, `normalizeDetail`).

A cli `describeCall` hook that pre-empts truncation SHALL gate on `DETAIL_MAX_LENGTH`
from the barrel. A copy of the number in cli code drifts when the harness retunes
its own cap. The hook then states a bound the emit site does not enforce.

#### Scenario: No deep imports in cli code

- **WHEN** the cli's harness-facing modules are inspected
- **THEN** every harness import resolves from the package barrel, none from deep subpaths

#### Scenario: The turn engine reaches the resolver through the barrel

- **WHEN** the turn engine types its resolver argument and its refusal outcome
- **THEN** `ThreadAgentResolver` and `UnregisteredThreadType` resolve from the package barrel

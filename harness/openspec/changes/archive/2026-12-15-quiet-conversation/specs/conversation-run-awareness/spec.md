## ADDED Requirements

### Requirement: The prose does not repeat a card or report the plumbing

The conversation prompt MUST tell the agent that the prose gives only the decision, the risk, or the next question about what a card shows. The prompt MUST tell the agent not to write a run id, a plan id, or another internal id in its prose, and not to list the steps of a plan card or a run card. The prompt MUST tell the agent not to report a write of the working memory, a compaction, or a data profile. The rule MUST be part of the constant prompt of the conversation agent.

#### Scenario: The prompt carries the quiet rules

- **WHEN** the conversation agent is assembled
- **THEN** its system prompt tells it not to write internal ids, not to list the steps of a card, and not to report memory writes, compaction, or profiling
- **AND** the system prompt is the same for each thread

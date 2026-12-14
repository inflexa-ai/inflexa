## ADDED Requirements

### Requirement: The memory tool is quiet

`update_working_memory` MUST be a quiet tool. A write to the working memory is plumbing of the agent, thus the stream of a turn and the stored display of the conversation hold no frame of it. The write still lands, and the model still reads the result of the call.

#### Scenario: A memory write does not show in the conversation

- **GIVEN** a turn in which the agent calls `update_working_memory` to set the goal
- **WHEN** a reader reads the frames of the turn
- **THEN** no frame names `update_working_memory`
- **AND** the working memory of the analysis holds the new goal

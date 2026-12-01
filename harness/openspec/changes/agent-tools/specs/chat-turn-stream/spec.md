## MODIFIED Requirements

### Requirement: The stream of a turn includes the frames of its sub-agents

A sub-agent of a turn writes to the stream of its own workflow. The stream of the caller MUST name the child workflow when the child starts. The reader of a turn MUST merge the frames of each child that the turn names, and each frame keeps its source.

#### Scenario: The planner streams under the conversation agent

- **WHEN** the conversation agent starts a planner with `start_agent`, and the planner calls tools
- **THEN** the reader of the turn gives the tool frames of the planner, with the call path of the conversation agent and then the planner

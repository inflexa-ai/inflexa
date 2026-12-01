## MODIFIED Requirements

### Requirement: A child gives its usage to the total of the turn

The result of a child MUST carry the usage of its model calls. The caller MUST add that usage to the total of the turn. The input of a child MUST hold no credential of a request.

#### Scenario: The turn total holds the planner

- **WHEN** a turn starts a planner with `start_agent`, and the planner makes three model calls
- **THEN** the finish of the turn holds the tokens of the root calls and of the three planner calls

### Requirement: The sub-agents of one reply run at the same time

When one reply calls two sub-agents, the two children MUST run at the same time. A replay MUST give each call the result of its own child.

#### Scenario: Two analogy reports in one round

- **WHEN** the conversation agent calls `start_agent` with the role analogy two times in one reply
- **THEN** the two reasoners run at the same time, and each call gets its own report on a replay

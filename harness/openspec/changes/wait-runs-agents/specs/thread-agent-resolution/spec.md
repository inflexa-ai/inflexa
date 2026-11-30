# Spec Delta

## ADDED Requirements

### Requirement: An instance thread resolves to no agent

The thread types `planner` and `analogy` MUST resolve to no agent of the registry. A turn that a host opens on an instance thread MUST give `agent_unresolved`. The turns of an instance run only as the background call of a call of its parent (see the agent-instances capability).

#### Scenario: A host opens a turn on the planner thread

- **GIVEN** the planner thread of a conversation
- **WHEN** a host opens a turn on it
- **THEN** the result is `agent_unresolved`, and the planner thread holds no new turn

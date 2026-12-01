# Spec Delta

## ADDED Requirements

### Requirement: A run thread and a step thread resolve to no host turn

The thread types `run` and `step` MUST resolve to no agent for a turn that a host opens, and such a turn MUST give `agent_unresolved`. The harness MUST resolve the run agent for a wake turn of a `run` thread. A `step` thread has one turn, the sandbox-step workflow of its step.

#### Scenario: A host opens a turn on a run agent thread

- **GIVEN** the run agent thread of a run
- **WHEN** a host opens a turn on it
- **THEN** the result is `agent_unresolved`, and the thread holds no new turn

#### Scenario: A wake turn of a run agent thread

- **GIVEN** a free run agent thread
- **WHEN** an item that wakes arrives in its inbox
- **THEN** a turn of the run agent starts

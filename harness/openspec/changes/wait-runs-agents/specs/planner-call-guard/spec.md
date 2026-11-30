# Spec Delta

## MODIFIED Requirements

### Requirement: A placeholder text gets a refusal

A terminal tool or `ask` that takes a text MUST refuse a text that is a placeholder or shorter than a few characters. The question of the `ask` tool and the reason of the blocker tool are such texts. The refusal names the fault, it records no outcome, and the run continues.

#### Scenario: A placeholder clarification

- **GIVEN** a planner that calls `ask` with the question "Placeholder, not used"
- **WHEN** the tool runs
- **THEN** it gives a refusal, no item goes to the parent, and a later call with a real question puts the `agent.ask` item

## MODIFIED Requirements

### Requirement: A script tool asks no approval and starts no workflow

A script runs as one tool call. Thus no surface can ask the user about a nested call, and a nested call cannot start a child workflow. The loop MUST throw at the open of a conversation when a script tool of the agent has an approval hook or starts a workflow. The error MUST name the tool and the agent. A step that did not complete runs its whole script again, thus a script tool that writes MUST accept the same write again, or the agent MUST refuse the second run of the script.

#### Scenario: A script tool with an approval hook

- **GIVEN** an agent `a` with the script tool `write_note`, which has an approval hook
- **WHEN** the loop opens a conversation of the agent
- **THEN** the loop throws `the script tool write_note of agent a asks an approval or starts a workflow`

### Requirement: A script is one durable step

Inside a workflow, a `run_script` call MUST be one durable step of the loop, the same as each other tool that starts no workflow. A nested call MUST NOT be a step of its own. A replay MUST give the result of the script from its checkpoint, and it MUST NOT run a nested call again. A step that did not complete runs the whole script again on recovery.

An agent MUST be able to refuse a script before it starts. `run_script` MUST ask the agent after it saved the script and before the VM starts. When the agent refuses, the script MUST NOT run, no nested call starts, and the call gives the error of the agent.

#### Scenario: A replay runs no lookup again

- **GIVEN** a chat turn whose loop completed a `run_script` call that called `pubmed`, and then stopped
- **WHEN** the turn recovers
- **THEN** the `run_script` call gives its result from its checkpoint, and `pubmed` does not run

#### Scenario: An agent that refuses a second run

- **GIVEN** an agent that refuses a script whose earlier run did not end
- **WHEN** the call of the script runs again on recovery
- **THEN** no nested call starts, and the agent reads the error

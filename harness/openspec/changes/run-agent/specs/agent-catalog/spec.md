# Spec Delta

## MODIFIED Requirements

### Requirement: Each agent has one role

Each agent MUST have exactly one role: `chat`, `planner`, `executor`, `profiler`, `run`, `analogy` or `reporter`. A custom agent can have each role. Each enabled executor is available to the plans. Each other role has one active agent at a time.

#### Scenario: The built-in agents and their roles

- **WHEN** the built-in agent definitions are listed
- **THEN** they are `inflexa` (`chat`), `planner` (`planner`), `analyst` and `drug-analyst` (`executor`), `data-profiler` (`profiler`), `runner` (`run`), `analogy` (`analogy`) and `reporter` (`reporter`)

#### Scenario: A user changes the attachments of the planner

- **GIVEN** a `builtin` entry for `planner` that adds the MCP server `lims`
- **WHEN** the planner makes a plan
- **THEN** the planner can call the tools of `lims`

#### Scenario: A custom executor gets the role tools

- **GIVEN** a custom executor that attaches no connector, no MCP server and no skill
- **WHEN** its agent is built
- **THEN** its tools hold `execute_command`, `write_file`, `read_file`, `ask`, `progress`, `report` and `submit`

#### Scenario: A custom agent of another role resolves

- **WHEN** a custom entry has the role `planner`
- **THEN** the entry is in the resolved agents, and it is not an executor

### Requirement: The role gives the role tools

The role MUST give the role tools, and an agent definition MUST NOT name a role tool. Each role tool keeps the condition of its own capability. For example, `link_packages` exists only when the embedder binds the farm extension. The role tools of an executor are listed in the `harness-sandbox-agents` capability. The role tools of the `run` role are listed in the run-agent capability.

#### Scenario: The role tools of an executor

- **WHEN** a custom executor is built
- **THEN** it holds the workspace tools, the lease tools, `inspect_data_profile`, `ask`, `progress`, `report`, `submit`, `list_available_packages` and the skill tools

#### Scenario: The role tools of the run role

- **WHEN** the built-in `runner` is built
- **THEN** it holds `send_to_agent`, `ask`, `progress`, `report`, `submit`, the read tools of the workspace, and the lookups of its connectors

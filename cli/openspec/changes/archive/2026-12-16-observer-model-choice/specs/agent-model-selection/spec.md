## MODIFIED Requirements

### Requirement: Each agent has a saved model choice on the shared connection

The `models` config block MUST carry an `agents` map with the roles `conversation` (the chat agent and its sub-agents), `sandbox` (the step agents, the data profile, the run synthesis, and the step metadata), and `observer` (the observation log of a chat thread). Each entry is the saved choice of the role. An entry MUST NOT name its own provider or endpoint. A key of a role that does not exist MUST NOT stop the load of the file.

A saved choice has one of these values:

- a model id of the one configured connection (`model-connection`)
- `null`, which is Auto: the role runs the model that the proxy elects (`default-model-election`), under the check of the provider family. For `observer`, Auto is its default (see "A proxy observer defaults to the small model that the proxy serves"). Auto is valid only for a cliproxy connection. Under a direct connection, `null` counts as no choice.

A role with no entry takes `harness.model`, the older setting for all roles, as its choice. The `observer` role takes its default in place of `harness.model`. With no `harness.model`, the role has no choice. A choice of the role, also Auto, MUST win over `harness.model`. The setup gate, the boot, and the agent view MUST read the choice with the same rule.

A boot that runs without the gate MUST elect the model of a role with no choice under a cliproxy connection. Under a direct connection, it MUST fail with `model_required`, which names each such role. The composition MUST make one chat-provider instance for each distinct model and effort, and one stable swappable handle for each role. Each consumer of the model identity of a role MUST get the resolved value.

#### Scenario: Two roles, two models, one connection

- **WHEN** the connection is cliproxy/anthropic and `models.agents` is `{ conversation: "claude-opus-4-8", sandbox: "claude-sonnet-4-5" }`
- **THEN** chat turns run on `claude-opus-4-8`, and the step, profile, and internal analysis agents run on `claude-sonnet-4-5`
- **AND** the two roles use the same proxy endpoint and key

#### Scenario: An Auto role runs the elected model

- **GIVEN** a cliproxy connection, `harness.model` set to `claude-sonnet-4-5`, and `models.agents` set to `{ conversation: null }`
- **WHEN** the runtime boots, and the proxy elects `claude-opus-5-5`
- **THEN** `conversation` runs `claude-opus-5-5`, and `sandbox` runs `claude-sonnet-4-5`

#### Scenario: One `harness.model` serves each role

- **WHEN** `models.agents` is absent and `harness.model` names one id
- **THEN** `conversation` and `sandbox` resolve to that id
- **AND** under a cliproxy connection, `observer` runs the small model of the provider, and under a direct connection, `observer` runs that id

#### Scenario: Direct mode takes the small model of the provider

- **WHEN** a direct anthropic connection has `harness.model`, and `models.agents.observer` is `claude-haiku-5-5`
- **THEN** `observer` runs `claude-haiku-5-5`

#### Scenario: Direct mode gives the observer the chat model

- **WHEN** a direct anthropic connection has `harness.model`, and `models.agents` names no `observer`
- **THEN** `observer` runs the choice of `conversation`, here `harness.model`, and no small model

#### Scenario: Direct mode requires each role

- **WHEN** a direct connection has no `harness.model`, and only `models.agents.conversation` names a model
- **THEN** a boot without the gate fails one time with `model_required` that names `sandbox`
- **AND** `sandbox: null` gives the same result

#### Scenario: A config file with a `utility` key

- **GIVEN** a config file whose `models.agents` and `models.efforts` hold a `utility` key
- **WHEN** the cli reads the file
- **THEN** the file loads, each role keeps its choice, and no agent `utility` exists

### Requirement: A provider with no small model gives the observer the chat model

When the connection is direct, or the provider has no small model, the `observer` with no choice, or with Auto, MUST take the choice of `conversation`. Thus the observer runs the chat model, and the boot does not fail for the observer. A live switch of the chat model MUST move such an observer to the same model.

#### Scenario: A provider with no small model falls back to the chat model

- **GIVEN** a connection of the provider `qwen`, and no observer choice
- **WHEN** the runtime boots
- **THEN** `observer` runs the model of `conversation`, and the boot does not fail

#### Scenario: A live switch of the chat model moves the observer

- **GIVEN** a ready runtime of the provider `qwen`, and no observer choice
- **WHEN** a client switches `conversation` to `qwen3-max`
- **THEN** `observer` runs `qwen3-max`

#### Scenario: A direct observer with no choice runs the chat model

- **GIVEN** a direct anthropic connection, `models.agents` set to `{ conversation: "claude-sonnet-5" }`, and no observer choice
- **WHEN** the runtime boots
- **THEN** `observer` runs `claude-sonnet-5`, and the boot sends no check of a small model

### Requirement: A pin of setup does not reach the observer

A model that setup pins for each role MUST reach only `conversation` and `sandbox`. The `observer` keeps its own choice or its default: under a cliproxy connection, the small model of the provider, else the choice of `conversation`. Under a direct connection, the default is the choice of `conversation`.

#### Scenario: A pin keeps the observer on the small model

- **GIVEN** a cliproxy anthropic setup with the answered model `claude-sonnet-5`
- **WHEN** setup pins the model
- **THEN** `models.agents` holds `claude-sonnet-5` for `conversation` and `sandbox`, and no `observer` key, thus `observer` runs `claude-haiku-5-5`

#### Scenario: A direct pin gives the observer the chat model

- **GIVEN** a direct anthropic setup with the answered model `claude-sonnet-5`
- **WHEN** setup writes the connection
- **THEN** `models.agents` holds `claude-sonnet-5` for `conversation` and `sandbox`, and no `observer` key, thus `observer` runs `claude-sonnet-5`

## RENAMED Requirements

- FROM: `### Requirement: The observer defaults to the small model of the provider`
- TO: `### Requirement: A proxy observer defaults to the small model that the proxy serves`

## MODIFIED Requirements

### Requirement: A proxy observer defaults to the small model that the proxy serves

The table of the known providers MUST give a conventional small model next to the conventional default model, where the convention is clear: `claude-haiku-5-5` for `anthropic`, `gpt-5-mini` for `openai`, and `gemini-2.5-flash` for `google`. Under a cliproxy connection, an `observer` role with no choice, or with Auto, MUST run the small model of the configured provider. The boot, and a save of Auto on a live runtime, MUST ask the proxy if it serves that model, with the check of `default-model-election`. When the answer is a definite "not found", the observer MUST run the model of `conversation`, and the boot MUST log the change one time, at `warn`. An inconclusive answer keeps the small model. A direct connection never takes the small model.

#### Scenario: An observer with no choice runs Haiku

- **GIVEN** a cliproxy/anthropic connection, and `models.agents` with no `observer`
- **WHEN** the runtime boots, and the proxy serves `claude-haiku-5-5`
- **THEN** `observer` runs `claude-haiku-5-5`

#### Scenario: A small model that the proxy does not serve gives the observer the chat model

- **GIVEN** a cliproxy/anthropic connection, `models.agents` with no `observer`, and a proxy that answers "not found" for `claude-haiku-5-5`
- **WHEN** the runtime boots
- **THEN** `observer` runs the model of `conversation`, and one `warn` record names the two models

#### Scenario: An inconclusive check keeps the small model

- **GIVEN** a cliproxy/anthropic connection, `models.agents` with no `observer`, and a proxy whose check of `claude-haiku-5-5` is inconclusive
- **WHEN** the runtime boots
- **THEN** `observer` runs `claude-haiku-5-5`

#### Scenario: Auto replaces a model that the user chose

- **GIVEN** a ready runtime whose observer runs a model that the user chose
- **WHEN** a client saves Auto for `observer`
- **THEN** the observer runs the small model of the provider

#### Scenario: Auto on a live runtime checks the small model

- **GIVEN** a ready cliproxy runtime, and a proxy that answers "not found" for the small model of the provider
- **WHEN** a client saves Auto for `observer`
- **THEN** the observer runs the model that the chat runs now

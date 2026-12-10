# Spec Delta

## ADDED Requirements

### Requirement: The chat agent attaches the creator skills in each host

The built-in chat agent `inflexa` MUST declare `skill-creator` and `template-creator` in its default skills. The harness gives the defaults, thus the chat agent of each host gets the two skills, and a host adds no skill to a built-in agent. The text of each creator skill MUST NOT name a host, a command of a host, a draft, or a publish step.

#### Scenario: A host reads the defaults of the chat agent

- **WHEN** a host reads the default skills of `inflexa` from `BUILTIN_AGENT_INFO`
- **THEN** the list holds `skill-creator` and `template-creator`

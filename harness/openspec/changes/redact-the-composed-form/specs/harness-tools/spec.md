# Delta: harness-tools

## ADDED Requirements

### Requirement: The redaction reads the composed form of a text

`redactSecrets` and `redactSplitSecrets` MUST read a text as it is and in its composed Unicode form. The result MUST hold no secret in the two forms. Secrets that overlap MUST get one marker. A text with no secret MUST come back unchanged. The message of a person MUST hold no secret in the form that the harness stores.

#### Scenario: A text with no secret keeps its form

- **GIVEN** a file name with a decomposed accent
- **WHEN** `redactSecrets` runs
- **THEN** the name comes back unchanged

#### Scenario: Two secrets that overlap

- **GIVEN** a database connection URI that ends with an API key
- **WHEN** `redactSecrets` runs
- **THEN** one marker replaces the whole text of both

## ADDED Requirements

### Requirement: The settings name the built-in model

The body of `GET` and `PATCH /api/v1/settings` MUST give `embeddingDefaults.builtinModelName`, the display name of the pinned built-in embedding model. A GUI shows the name in the embedding step. The name MUST come from the same pin as the model file.

#### Scenario: The settings give the model name

- **WHEN** a client sends `GET /api/v1/settings`
- **THEN** `embeddingDefaults.builtinModelName` is `bge-small-en-v1.5`, beside `builtinModelPath` and `localDimensions`

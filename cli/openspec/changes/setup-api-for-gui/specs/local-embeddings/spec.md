## ADDED Requirements

### Requirement: The settings name the built-in model

The body of `GET` and `PATCH /api/v1/settings` MUST give these fields of the pinned built-in embedding model in `embeddingDefaults`:

- `builtinModelName`: the display name. It MUST come from the same pin as the model file.
- `builtinModelPublisher`: the publisher of the model.
- `builtinModelBytes`: the size of the model file on disk, or `null` when the file is not installed.

#### Scenario: The settings give the model name

- **WHEN** a client sends `GET /api/v1/settings`
- **THEN** `embeddingDefaults.builtinModelName` is `bge-small-en-v1.5` and `builtinModelPublisher` is `BAAI`, beside `builtinModelPath` and `localDimensions`

#### Scenario: The settings give the size of an installed model

- **WHEN** the built-in model file is installed, and a client sends `GET /api/v1/settings`
- **THEN** `embeddingDefaults.builtinModelBytes` is the size of the file in bytes
- **AND** with no file, `builtinModelBytes` is `null`

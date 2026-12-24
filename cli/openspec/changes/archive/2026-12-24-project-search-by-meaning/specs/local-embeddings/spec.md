## ADDED Requirements

### Requirement: The built-in model gives its lowest similarity

The provider of the built-in model file SHALL give `minSimilarity`, the measured lowest cosine similarity of a hit by meaning for `bge-small-en-v1.5`. The provider of each other model file SHALL give none, also for a file of the same vector width, because nobody measured that model.

#### Scenario: The built-in model
- **WHEN** `createLocalEmbeddingProvider` gets the path of the built-in model file
- **THEN** the provider gives `minSimilarity` 0.62

#### Scenario: A custom GGUF
- **WHEN** `createLocalEmbeddingProvider` gets the path of a different model file, with no width
- **THEN** the provider has no `minSimilarity`

# local-server Specification

## ADDED Requirements

### Requirement: The server gives the provenance document of an analysis

`GET {A}/provenance/document` MUST give `{ provJson, chainHash, signature }`. `provJson` MUST be the exact stored text, because the chain hash covers it. `chainHash` and `signature` MUST be empty for a document that is not signed. The route MUST flush the recorder first, thus the document holds the appends of this process. It MUST answer 404 `not_found` when the analysis has no record. It MUST need no runtime.

#### Scenario: The signed document

- **GIVEN** an analysis with an event that the recorder did not store yet
- **WHEN** a client reads `GET {A}/provenance/document`
- **THEN** the document holds the event, and its chain hash and its signature are those of the stored row

#### Scenario: A document with no signature

- **WHEN** a client reads the document of an analysis whose row has no chain hash and no signature
- **THEN** the body has the document, an empty `chainHash`, and an empty `signature`

#### Scenario: No record yet

- **WHEN** a client reads the document of an analysis with no provenance
- **THEN** the server answers 404 `not_found`

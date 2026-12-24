# Spec Delta

## ADDED Requirements

### Requirement: The verdict on the provenance names its document

`GET {A}/provenance/verify` MUST give the verdict on the stored document of the analysis, and `chainHash`. The value MUST be the `chainHash` that `GET {A}/provenance/document` gives for the document that the server checked, from the same read as the check. It MUST be in the answer for each status when the analysis has a document. Without a document, the answer MUST NOT have it.

#### Scenario: The verdict names its document

- **GIVEN** a stored document that the recorder replaces with a newer one
- **WHEN** a client reads the verdict and the document before and after the change
- **THEN** each verdict has the chain hash of the document of its time, also when the status is `tampered` or `no-key`

#### Scenario: The document has no signature

- **WHEN** a client reads the verdict on a document that is not signed
- **THEN** the status is `unsigned`, and `chainHash` is empty

#### Scenario: No document

- **WHEN** a client reads the verdict of an analysis with no provenance, with a good key or a damaged key
- **THEN** the answer has no `chainHash`


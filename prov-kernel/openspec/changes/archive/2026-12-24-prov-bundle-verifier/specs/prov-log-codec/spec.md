# Spec Delta

## ADDED Requirements

### Requirement: A trusted key works without Ed25519 in WebCrypto

A trusted key MUST verify a signature also in a runtime whose WebCrypto has no Ed25519. For each envelope whose result the format gives, the result MUST be the same as with WebCrypto.

#### Scenario: A browser with no Ed25519

- **WHEN** WebCrypto refuses the algorithm Ed25519
- **THEN** each envelope of the vectors gives the same result as in a runtime that has it

### Requirement: The result of each signature is visible

A reader of an envelope MUST be able to tell a wrong signature of a known key from a signature of an unknown key, for each signature of the envelope.

#### Scenario: One signature is wrong and one is unknown

- **WHEN** an envelope has a wrong signature of a known key and a signature that names an unknown key
- **THEN** the reader does not call the record a forgery

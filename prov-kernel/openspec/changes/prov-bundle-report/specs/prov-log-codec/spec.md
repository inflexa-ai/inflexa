# Spec Delta

## MODIFIED Requirements

### Requirement: The result of each signature is visible

A reader of an envelope MUST be able to tell a wrong signature of a known key from a signature of an unknown key, for each signature of the envelope.

#### Scenario: One signature is wrong and one is unknown

- **WHEN** an envelope has a wrong signature of a known key and a signature that names an unknown key, and a caller asks for the result of each signature
- **THEN** the first result is a wrong signature of a known key, and the second one is a signature of an unknown key

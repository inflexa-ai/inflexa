## MODIFIED Requirements

### Requirement: Deny-first read guard


The system SHALL provide `canRead(roots, absPath)` returning true if and only if `absPath` is within any readable root (which includes the writable output directory), using the same boundary-safe containment, and false otherwise.

#### Scenario: Read of a declared input is allowed

- **WHEN** `canRead(roots, "<readRoot>/file")` is checked
- **THEN** it returns true

#### Scenario: Read inside the output directory is allowed

- **WHEN** `canRead(roots, "<outputDir>/result.txt")` is checked
- **THEN** it returns true (the writable root is also readable)

#### Scenario: Read outside all roots is denied

- **WHEN** `canRead(roots, "/etc/passwd")` is checked and that path is in no root
- **THEN** it returns false

## REMOVED Requirements

### Requirement: Compute an analysis's read/write roots

**Reason**: The table `analysis_inputs` goes, thus no analysis has declared inputs to resolve. No production code calls `computeRoots`.

**Migration**: None.

# artifact-manifest

## REMOVED Requirements

### Requirement: Optional external sync tracking
**Reason**: No host reads the outputs that wait for a sync, and the listing gives no key to an output.
**Migration**: "An output holds its external id and its key".

## ADDED Requirements

### Requirement: An output holds its external id and its key

An output of a step SHALL hold `artifact_id`, which `setArtifactIds` writes in a batch after the external registration, and `file_key`, the key of its stored copy, which `recordStoredFiles` writes. A registry with no external system and a host that stores no output MAY leave both null, because the bytes are in the local workspace tree.

#### Scenario: The ids of an output

- **WHEN** a step registers an output
- **THEN** `artifact_id` and `file_key` are null
- **WHEN** the external registration succeeds, and the host records the stored copy with a key
- **THEN** `artifact_id` is the external id, and `file_key` is that key

# data-profile-init

## REMOVED Requirements

### Requirement: The shape of the stored profile is a strict contract
**Reason**: The target of one file now holds a key, and a stored result stays when a migration can give it the new shape.
**Migration**: "The stored profile has one strict shape".

## ADDED Requirements

### Requirement: The stored profile has one strict shape

The type of the stored result SHALL be declared in the contracts of the package, beside the run literal of the profile, and a consumer SHALL import it without the ledger module. A field that each writer sets SHALL be required in the type, and an absent value SHALL be `null` or an empty list. The target of a file and of a dataset SHALL hold `fileKey`, the key of the file or null. The type SHALL declare no field of an earlier shape. The migration of a changed shape SHALL give each stored result the new shape or clear it, thus each stored result has the shape of its release. No agent SHALL get a key.

#### Scenario: A consumer interprets a stored profile without the ledger

- **WHEN** a consumer imports the type of the stored profile
- **THEN** it gets it from the contracts, and it needs no module that reads the ledger row

#### Scenario: A stored profile from before the keys

- **GIVEN** a stored profile whose targets hold no `fileKey`
- **WHEN** the harness of this release migrates the state
- **THEN** each target of a file and of a dataset holds `fileKey: null`, and the next profile replays it by its paths with no model call

#### Scenario: An agent reads the profile

- **WHEN** an agent calls `inspect_data_profile`
- **THEN** no part of the answer holds a key

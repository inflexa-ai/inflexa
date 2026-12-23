# Spec Delta

## ADDED Requirements

### Requirement: A written item records when its content changed

An item of a file that the harness wrote SHALL hold the time when its content changed, on the clock of the database. A second write with the same hash SHALL keep that time. A second write with another hash SHALL set it. A second write of a synthesis, which has no hash, SHALL set it.

#### Scenario: A registration that runs again

- **GIVEN** a step whose registration wrote an item, and that registers the same bytes again
- **WHEN** the second registration lands
- **THEN** the item keeps its time of change

#### Scenario: A registration with other bytes

- **GIVEN** a step whose registration wrote an item, and that registers other bytes at the same path
- **WHEN** the second registration lands
- **THEN** the item holds the time of the second registration

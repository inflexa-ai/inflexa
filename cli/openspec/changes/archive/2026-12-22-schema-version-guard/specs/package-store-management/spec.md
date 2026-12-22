# Spec Delta

## ADDED Requirements

### Requirement: A delete of store content needs a database that answers

`inflexa store reclaim` and the debris pass MUST read the live acquisitions from the database before they delete. When that read fails, the reclaim MUST fail with the reason, the debris pass MUST yield, and neither MUST start the provisioner. A failed read MUST NOT count as no live acquisition.

#### Scenario: A reclaim with a database that does not answer

- **GIVEN** a store directory that nothing references, a live acquisition, and a database above the newest migration
- **WHEN** a reclaim or a debris pass starts
- **THEN** no container starts, and the store does not change

### Requirement: A flush that cannot run leaves the approvals in the pending set

A flush MUST take the entries of the pending set only after its wait for a reclamation. When it cannot take them, it MUST report the reason, and the entries MUST stay. The claim of the entries and the rows of their flights MUST be one transaction. The sweep MUST put the approvals of a `queued` flight with a dead holder back into the pending set. While a reclamation runs, the server MUST NOT start a flush child, because the entries stay visible and each window of the gate would start one more.

#### Scenario: A newer CLI migrates while a flush waits

- **GIVEN** an approved add, and a flush that waits for a live reclamation
- **WHEN** a newer CLI migrates the database, and the reclamation ends
- **THEN** the flush reports the two versions, and the add is still in the pending set

#### Scenario: A newer CLI migrates while a flush waits for a slot

- **GIVEN** a flush that took an approved add and waits for a slot of the concurrency cap
- **WHEN** a newer CLI migrates the database, the flush exits, and the newer CLI reads the flights
- **THEN** the add is in the pending set again, for each analysis that asked for it

#### Scenario: A newer CLI migrates while a flush takes the adds

- **GIVEN** a flush that deleted the entries of the pending set and did not write their flights
- **WHEN** a newer CLI starts its migration
- **THEN** the migration waits for the flush, and each add has its flight

#### Scenario: A reclamation holds the start of the flush

- **GIVEN** a local server, an approved add, and a live reclamation
- **WHEN** the windows of the 10-second gate pass, and then the reclamation ends
- **THEN** no flush child starts before the end, one flush child starts after it, and the add lands

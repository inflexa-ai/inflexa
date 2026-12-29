## MODIFIED Requirements

### Requirement: The pool of the harness is on the system database of DBOS

The pool that a host gives to the harness MUST connect to the database that DBOS uses as its system database. `bootHarness` MUST compare the two before it applies a migration. When they differ, the boot MUST fail with an error that names the two databases and the rule. When the system database does not answer, or when it cuts the connection of the check, the boot MUST fail with an error that names the database. The process of the host MUST go on. Each error MUST hold no password.

#### Scenario: A pool on a different database

- **GIVEN** a host whose pool and whose DBOS configuration name two databases
- **WHEN** the harness boots
- **THEN** the boot fails before DBOS launches, and the error names the two databases

#### Scenario: The system database cuts the connection of the check

- **WHEN** the server of the system database cuts the connection while the boot compares the two databases
- **THEN** the boot fails with an error that names the database, and the process goes on

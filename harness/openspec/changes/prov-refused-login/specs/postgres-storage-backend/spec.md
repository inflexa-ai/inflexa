## ADDED Requirements

### Requirement: The end of a session does not stop the process of the host

The end of a session of the app pool MUST NOT stop the process of the host, while the session is idle and while the harness uses it. This MUST be true for a pool of `createPool` and for each pool that a host gives to `bootHarness`, also for a session that the host opened before the boot. The statement that ran on the session MUST fail.

#### Scenario: The server ends a session in use of a pool of the host

- **GIVEN** a host that gives `bootHarness` a pool of its own with an open session, and that adds no listener to it
- **WHEN** the server ends that session during a transaction of the harness
- **THEN** the transaction fails, and the process goes on

#### Scenario: An idle session is lost

- **WHEN** the connection of an idle session of the pool is lost
- **THEN** the pool drops the session, and the process goes on

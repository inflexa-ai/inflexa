## ADDED Requirements

### Requirement: The credential state of the proxy names a dead login

When a probe of the launch gate is ambiguous, or a cliproxy turn fails, the CLI MUST read the credential state from the management API of the proxy. A dead login MUST be the verdict only when each credential that is not disabled has a dead-login status or a dead-login cooldown. The dead-login status messages MUST be those of the pinned proxy for a refresh that only a new login fixes.

#### Scenario: A rejected refresh token is a dead login

- **WHEN** the only credential that is not disabled has the status `error` with the message `unauthorized (refresh token invalid)`, `invalid grant (retrying)`, `unauthorized`, or `invalid_grant`
- **THEN** the verdict is a dead login

#### Scenario: A transient refresh failure is not a dead login

- **WHEN** the only credential that is not disabled has the status `error` with the message `token expired`
- **THEN** the verdict is not a dead login

#### Scenario: One live credential keeps the verdict open

- **WHEN** one credential has a dead-login status and a second credential that is not disabled has none
- **THEN** the verdict is not a dead login

#### Scenario: A rate limit gives the earliest retry time

- **WHEN** a credential that is not disabled has a cooldown with the reason `quota` or `credential_quota` and a retry time
- **THEN** the verdict is a rate limit with the earliest retry time

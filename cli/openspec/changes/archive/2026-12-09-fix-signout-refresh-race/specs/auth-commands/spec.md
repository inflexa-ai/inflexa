## MODIFIED Requirements

### Requirement: Logout command

`inflexa auth logout` SHALL first attempt to revoke the stored refresh token at Auth0 (best-effort), then delete the local token file, and SHALL be idempotent — it exits zero even when no tokens are stored or revocation fails. Local credential deletion SHALL never be blocked by revocation failure. The command SHALL also delete the license key file `<data>/license-key`, also when no tokens are stored. The revocation and the deletion SHALL hold the refresh lock of the session layer. When the command cannot take the lock (a different process holds it past the lock wait, or the lock file cannot be made), the command SHALL keep `auth.json`, print the failure, and exit non-zero.

#### Scenario: Successful logout

- **WHEN** a logged-in user runs `inflexa auth logout`
- **THEN** the refresh token is revoked at Auth0, `auth.json` is deleted, and a success message is printed

#### Scenario: Revocation unreachable

- **WHEN** a logged-in user runs `inflexa auth logout` while offline
- **THEN** the CLI prints a warning that server-side revocation failed, still deletes `auth.json`, and exits zero

#### Scenario: Already logged out

- **WHEN** the user runs `inflexa auth logout` with no stored tokens and no license key
- **THEN** the CLI prints that no one is logged in and exits zero

#### Scenario: A license key and no sign-in

- **WHEN** the user runs `inflexa auth logout` with a stored license key and no stored tokens
- **THEN** the CLI deletes the license key file, prints that it deleted the license key, and exits zero

#### Scenario: The lock cannot be taken

- **WHEN** a logged-in user runs `inflexa auth logout` and the refresh lock cannot be taken
- **THEN** the CLI prints that it could not sign out, prints no success message, `auth.json` stays, and the exit code is not zero

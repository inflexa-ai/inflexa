# Spec Delta

## MODIFIED Requirements

### Requirement: Credential presence is decided structurally, never by expiry

The authenticated-state check of cliproxy MUST read only the `*.json` entries in the credential folder (`env.cliproxyAuthDir`). A credential whose JSON carries `disabled: true` MUST count as not authenticated. An unreadable or unparseable `*.json` entry MUST count as present, because the live probe decides validity, not the static check. The check MUST NOT use the `expired` timestamp of the credential. The access token expires each 8 hours by design, and the running proxy refreshes it. Thus a stale `expired` is normal.

#### Scenario: A logs-only auth dir is unauthenticated

- **WHEN** the credential dir contains only a `logs/` subdirectory (the credential JSON was deleted)
- **THEN** the check reports not authenticated, and `inflexa setup` and `inflexa up` offer the interactive login on a terminal
- **AND** a boot attempt of the local server in cliproxy mode ends in the phase `setup_required` with the step `connection` missing, and no boot step runs

#### Scenario: An operator-disabled credential is unauthenticated

- **WHEN** the only credential JSON carries `disabled: true`
- **THEN** the check reports not authenticated

#### Scenario: A past expired timestamp does not fail the static check

- **WHEN** a credential JSON has `disabled: false` and an `expired` timestamp in the past
- **THEN** the static check still reports authenticated, because the proxy refreshes the access token and only the live probe judges validity

### Requirement: A login of setup is made observable to an already-running proxy

The proxy loads credentials only at the start of its container. A write of the host to the mounted auth folder does not reach the file watcher of the running binary. Compose-up leaves a running container as it is. Thus an interactive provider login that completes while a proxy container runs MUST restart the proxy service. These logins are the authentication step of setup and the login of `inflexa up`. When no proxy container runs, no restart MUST occur: the next start of the container reads the auth folder. A restart that fails after a successful login MUST give an error that names the remedy.

The boot of the local server drives no login. With no credential on disk, a boot attempt MUST end in the phase `setup_required` with the step `connection` missing, and no boot step runs. A credential that the provider rejects MUST fail the boot with the reason `sign_in_required` and the `inflexa up` remedy.

#### Scenario: Forced re-login reaches the running proxy

- **GIVEN** the compose stack is up and the proxy is serving a dead credential
- **WHEN** `inflexa setup --provider <name>` completes a sign-in
- **THEN** the proxy service is restarted before setup exits, and the next chat uses the fresh credential without a relaunch

#### Scenario: A boot with no credential refuses instead of a login

- **GIVEN** a proxy auth dir with no usable credential
- **WHEN** the local server boots in cliproxy mode
- **THEN** the phase is `setup_required` with `connection` in `missing`, no boot step runs, and no login runs

#### Scenario: A boot with a dead credential refuses instead of a login

- **GIVEN** a proxy auth dir whose credential the provider rejects
- **WHEN** the local server boots in cliproxy mode
- **THEN** the boot fails with the reason `sign_in_required` and an error that names `inflexa up`, and no login runs

#### Scenario: No running proxy, no restart

- **WHEN** a login completes while no proxy container is running
- **THEN** no restart is attempted and the container reads the credential when it next starts

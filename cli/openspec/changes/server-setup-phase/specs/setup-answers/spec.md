# Spec Delta

## ADDED Requirements

### Requirement: The setup command of a managed customer resolves with no prompt

The batch answers MUST resolve the setup command of a managed customer with no prompt and no error. The command is `inflexa setup --yes` with `--connection direct`, `--base-url`, `--provider`, `--auth-command`, `--auth-scheme bearer`, `--model`, `--resource-share`, `--runtime podman`, and `--sandbox`. It has no `--refs`. A contract test MUST pin the resolved answers of this command.

#### Scenario: The managed customer command

- **WHEN** the answers resolve `inflexa setup --yes --connection direct --base-url https://gateway.example/v1 --provider anthropic --auth-command "helper token" --auth-scheme bearer --model claude-sonnet-4-5 --resource-share 50 --runtime podman --sandbox`
- **THEN** the batch resolution succeeds with the mode `direct`, each answered value, the credential source `command` with the scheme `bearer`, the runtime `podman`, the share 50, and the sandbox consent

### Requirement: A setup that succeeds asks a waiting server to boot

When `inflexa setup` succeeds, it MUST read the discovery file. A server in the phase `setup_required` or `failed` MUST get `POST /api/v1/server/boot`. No server, or a server in a different phase, MUST get no request. A setup that fails MUST send no request.

#### Scenario: A batch setup with a waiting server

- **GIVEN** a server in `setup_required`
- **WHEN** `inflexa setup --yes` succeeds
- **THEN** setup sends `POST /api/v1/server/boot`, and the server boots

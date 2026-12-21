## MODIFIED Requirements

### Requirement: The setup command of a managed customer resolves with no prompt

The batch answers MUST resolve the setup command of a managed customer with no prompt and no error. The command is `inflexa setup --yes` with `--connection direct`, `--base-url`, `--provider`, `--auth-command`, `--auth-scheme bearer`, `--model`, `--resource-share`, `--runtime podman`, and `--sandbox`. A contract test MUST pin the resolved answers of this command.

#### Scenario: The managed customer command

- **WHEN** the answers resolve `inflexa setup --yes --connection direct --base-url https://gateway.example/v1 --provider anthropic --auth-command "helper token" --auth-scheme bearer --model claude-sonnet-4-5 --resource-share 50 --runtime podman --sandbox`
- **THEN** the batch resolution succeeds with the mode `direct`, each answered value, the credential source `command` with the scheme `bearer`, the runtime `podman`, the share 50, and the sandbox consent

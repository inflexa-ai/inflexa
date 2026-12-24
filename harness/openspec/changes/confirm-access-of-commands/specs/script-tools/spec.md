## ADDED Requirements

### Requirement: A failure of the host at a nested call ends the script

When a nested call meets an outage of the host or a refused credential (`HostOutage` or `CredentialRefused`, also as the cause of its error), `run_script` MUST throw that failure, also when the script catches the error of the call. Thus the work pauses, as it does after a direct call of the tool.

#### Scenario: A file read in a script meets an outage

- **GIVEN** a script that calls `read_file` and catches each error
- **WHEN** the file store of the host fails with `HostOutage` as the cause
- **THEN** the work pauses with the cause `outage`, and the script gives no result

#### Scenario: The host refuses the credential of a nested call

- **GIVEN** a script that catches the error of a call whose tool throws `CredentialRefused`
- **WHEN** the script ends
- **THEN** `run_script` throws the refusal, and the work pauses with the cause `credential`

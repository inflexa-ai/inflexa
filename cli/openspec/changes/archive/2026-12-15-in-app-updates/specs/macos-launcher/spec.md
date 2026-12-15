# Spec Delta

## ADDED Requirements

### Requirement: The app puts back the previous binary

After it finds `inflexa`, the app SHALL run `inflexa --version` once, within 10 s, when `<binary>.prev` exists beside the binary with its links resolved, or when the app version is SemVer. When the run fails, and `<binary>.prev` exists, the app SHALL run `<binary>.prev --version`. A run fails when it exits with a status that is not 0, when a signal ends it, or when it does not start. A run past its limit SHALL NOT count as a failure, because the first run of a new binary can be slow. When that run succeeds, the app SHALL rename `<binary>.prev` to `<binary>`, run no upgrade in this open, and continue the open. When the rename fails, the error dialog of a failed open SHALL give the reason.

#### Scenario: A new binary that does not run

- **GIVEN** `~/.local/bin/inflexa --version` exits with 1, and `~/.local/bin/inflexa.prev --version` prints `0.29.5`
- **WHEN** the app opens
- **THEN** `~/.local/bin/inflexa` is the binary of `0.29.5`, no `.prev` stays, and the app runs `inflexa gui`

#### Scenario: A previous binary that does not run either

- **GIVEN** `inflexa --version` and `inflexa.prev --version` each exit with 1
- **WHEN** the app opens
- **THEN** the app changes no file, and runs `inflexa gui`

#### Scenario: A binary that runs

- **GIVEN** `inflexa --version` prints `0.29.6`, and `inflexa.prev` exists
- **WHEN** the app opens
- **THEN** the app keeps both files

#### Scenario: A first run past the limit

- **GIVEN** `inflexa --version` runs past 10 s, and `inflexa.prev` exists
- **WHEN** the app opens
- **THEN** the app keeps both files, runs no `inflexa.prev --version`, and runs `inflexa gui`

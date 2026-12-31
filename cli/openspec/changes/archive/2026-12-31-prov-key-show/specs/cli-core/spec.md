# Spec Delta

## MODIFIED Requirements

### Requirement: inflexa prov verify-file checks an exported provenance file

The system SHALL register `inflexa prov verify-file <path>` under the existing `prov` command group that checks a proof bundle or a released provenance export offline, with the options `--receipt <path>` (repeatable) and `--trust <path>`. The `prov-verify` capability owns what it reads, what it prints, and its exit codes. No database or analysis row is required. The action SHALL live in `src/modules/prov/verify.ts` and be lazy-imported from `src/cli/index.ts`.

#### Scenario: Verify-file subcommand is registered

- **WHEN** `inflexa prov --help` is run
- **THEN** the `verify-file` subcommand is listed

#### Scenario: Verify-file runs on exported files

- **WHEN** `inflexa prov verify-file ./provenance.json` is run with a valid sidecar alongside
- **THEN** the file and sidecar are read, verification is performed, and the verdict is printed to stdout

## ADDED Requirements

### Requirement: inflexa prov key show is a standalone read

The system SHALL register `inflexa prov key show` in a command group `key` under `prov`, with the kind `standalone` and the agent policy `auto`, whose one permitted option is `--json`. The `prov-signing` capability owns its behavior.

#### Scenario: Key show runs with no server

- **WHEN** `inflexa prov key show` runs while no server runs
- **THEN** it prints the key of this machine and starts no server

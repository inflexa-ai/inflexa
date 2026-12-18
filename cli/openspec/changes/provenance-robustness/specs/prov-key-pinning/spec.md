# prov-key-pinning Specification

## Purpose

Defines Ed25519 signing-key fingerprinting, local trusted keyring management, and origin-pinned verification for exported provenance attestations so recipients authenticate who signed an export rather than trusting an arbitrary embedded keypair.

## ADDED Requirements

### Requirement: Local trusted keyring persistence and test isolation

The CLI SHALL persist pinned third-party Ed25519 signer keys at
`env.provTrustedKeysPath` (`<configDir>/inflexa/prov_trusted_keys.json`) with
file mode `0600` (parent directory `0700`) via atomic temp-file and rename.
Each keyring entry SHALL carry `{ name, fingerprint, publicKey, addedAt }`
inside `{ version: 1, keys: [...] }`, where `publicKey` is `ProvPublicKeyJwk | null`
(`null` when registered from a bare `sha256:<64 hex>` fingerprint). A corrupt or schema-invalid
`prov_trusted_keys.json` MUST fail closed (`verify-error` / non-zero exit) and
MUST NEVER be treated as an empty keyring. The trust module SHALL expose a
test-override hook (`resetTrustedKeysForTests(overridePath?)`) matching
`resetSigningForTests`.

#### Scenario: Corrupt trusted keyring fails closed

- **GIVEN** a `prov_trusted_keys.json` containing malformed JSON or invalid schema
- **WHEN** `inflexa prov verify-file` or `inflexa prov key ls` reads the keyring
- **THEN** verification fails closed with `verify-error` and exits non-zero rather than treating the keyring as empty

#### Scenario: Trusted key persists with restricted permissions

- **WHEN** a user pins a signer key via `inflexa prov key trust alice alice.sig.json`
- **THEN** `prov_trusted_keys.json` is written atomically with mode `0600` and contains Alice's RFC 7638 `sha256:<64 hex>` fingerprint

### Requirement: CLI key management commands and agent policies

The CLI SHALL register `inflexa prov key` with four subcommands:
- `inflexa prov key show [--json]` (`AgentPolicy`: `auto`, `safeFlags: ["json"]`) — displays this machine's signing public key JWK and RFC 7638 fingerprint.
- `inflexa prov key ls [--json]` (`AgentPolicy`: `auto`, `safeFlags: ["json"]`) — lists this machine's local key (`self`) and all pinned keys in `prov_trusted_keys.json`.
- `inflexa prov key trust <name> <key-file-or-fingerprint>` (`AgentPolicy`: `blocked`) — pins a key from a `sha256:<64 hex>` fingerprint, a public JWK JSON file, a `prov_key.json` file (reading only `publicKey`), or a `.sig.json` attestation file.
- `inflexa prov key rm <name-or-fingerprint>` (`AgentPolicy`: `blocked`) — removes a pinned key by name or fingerprint.

#### Scenario: Show prints local machine fingerprint

- **GIVEN** a machine with an Ed25519 signing key at `env.provKeyPath`
- **WHEN** `inflexa prov key show --json` runs
- **THEN** stdout contains valid JSON with the public JWK and its `sha256:<64 hex>` RFC 7638 fingerprint

#### Scenario: Trust accepts attestation sidecar, public JWK, or bare fingerprint

- **WHEN** `inflexa prov key trust collaborator export.json.sig.json` runs, followed by `inflexa prov key ls`
- **THEN** the collaborator's fingerprint is listed and subsequent `inflexa prov verify-file` accepts exports signed by that key
- **AND** `inflexa prov key rm collaborator` removes the entry so subsequent bare `verify-file` rejects it as `untrusted-key`

#### Scenario: Agent policy blocks trust store mutations

- **WHEN** the command policy tree is inspected
- **THEN** `prov key show` and `prov key ls` are `auto` with `safeFlags: ["json"]`
- **AND** `prov key trust` and `prov key rm` are `blocked`

# Spec Delta

## MODIFIED Requirements

### Requirement: Keypair path in env

The system SHALL expose three provenance file paths under `<configDir>/inflexa/` in
`src/lib/env.ts`, following the existing pattern for `authPath` and `configPath`:
- `env.provKeyPath` (`<configDir>/inflexa/prov_key.json`)
- `env.provTrustedKeysPath` (`<configDir>/inflexa/prov_trusted_keys.json`)
- `env.provChainHeadsPath` (`<configDir>/inflexa/prov_chain_heads.json`)

#### Scenario: provKeyPath is derived from configDir

- **WHEN** `env.provKeyPath`, `env.provTrustedKeysPath`, and `env.provChainHeadsPath` are read
- **THEN** they return `<configDir>/inflexa/prov_key.json`, `<configDir>/inflexa/prov_trusted_keys.json`, and `<configDir>/inflexa/prov_chain_heads.json`

## ADDED Requirements

### Requirement: Strict fail-closed local keypair file lifecycle

`loadOrGenerateKeypair()`, `loadPublicKeyJwk()`, and `loadPublicKey()` in
`src/modules/prov/signing.ts` SHALL share one strict reader over
`env.provKeyPath`: only a confirmed `ENOENT` SHALL be treated as absence (triggering
atomic `O_CREAT|O_EXCL` temp + `linkSync` generation on write or `ok(null)` on
read-only verify). Every non-`ENOENT` read error (`EACCES`, `EISDIR`), malformed
JSON, JSON `null`, or invalid JWK structure SHALL fail closed with
`err({ type: "keypair_corrupt" })` and SHALL NEVER unlink or replace an existing
`prov_key.json`.

#### Scenario: Corrupt or unreadable prov_key.json fails closed without replacement

- **GIVEN** `prov_key.json` contains malformed JSON, JSON `null`, or triggers a non-`ENOENT` read error
- **WHEN** `loadOrGenerateKeypair()`, `loadPublicKeyJwk()`, or `loadPublicKey()` runs
- **THEN** each returns `err({ type: "keypair_corrupt" })` and leaves the existing file untouched on disk

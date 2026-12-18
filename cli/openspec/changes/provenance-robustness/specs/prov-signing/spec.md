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

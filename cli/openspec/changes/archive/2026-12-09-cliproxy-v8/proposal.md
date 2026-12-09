# Proposal

## Why

Inflexa pins CLIProxyAPI v7.3.17. The latest release is v8.1.18, a new major version. The issue (#994) asks for the latest release, with each sign-in of Inflexa still working. v8 changes the status messages of a dead login. Thus the launch gate and the failed-turn notice of Inflexa no longer find a dead Claude or Codex login.

## What Changes

- Pin the proxy image `eceasy/cli-proxy-api:v8.1.18` by its index digest. The login container and the compose service use the same pin.
- **BREAKING (upstream)**: v8 writes new status messages for a dead login (`unauthorized (refresh token invalid)`, `invalid grant (retrying)`), and v8 uses `token expired` only for a transient refresh failure. The credential verdict of Inflexa reads the v8 set.
- A login container that exits 0 counts as a success only when its output names the credential file that it saved, and that file is new or changed. The proxy exits 0 also when the login fails (v7 and v8), so a failed or timed-out login reported a success.
- No new sign-in provider. v8 also has the logins of Kimi, xAI, Meta, GitHub Copilot, Antigravity, and Devin, but a new login needs a real test, and the user has a Claude account only.

## Capabilities

### New Capabilities

### Modified Capabilities

- `postgres-provisioning`: the pin of the proxy image names v8.1.18. A provider login that exits 0 and saved no credential is a failed login.
- `cliproxy-credential-health`: the credential state of the proxy names a dead login by the status messages of the pinned version.
- `model-connection`: the sign-in route gives `failed` when the login container exits 0 and saved no credential.

## Impact

- `cli/src/modules/infra/compose.ts` (the pin), `credential_state.ts` (the verdict), `setup.ts` (the login core).
- No change of a config file format: v8 reads the legacy layout of `config.yaml` that Inflexa writes. At start, v8 adds a `server.server-id` key to the file. The text reads of Inflexa still find the client key and the management key.
- An existing install pulls the new image at its next `inflexa up` or `inflexa setup`. The credential files of v7 load in v8 with no change.

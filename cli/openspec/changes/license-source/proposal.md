# Proposal

## Why

The sidebar of Inflexa Pro shows the signed-in person and the license of the server, but it has no data. The UI reads only the local server of the CLI, thus the CLI must pass on the display fields that Nexus now sends (inflexa-ai/nexus#377) and the `picture` claim of the ID token (issue #963).

## What Changes

- The license call reads the optional display fields of the Nexus answers: the organizations of a signed-in user (`GET /api/v1/me/license`), and the nickname of the key with its organization (`GET /api/v1/license-key`). An older Nexus sends no display fields, and its answer keeps working.
- The state `ready` of `GET /api/v1/license` carries `source`: `{kind: "user", organizations}` or `{kind: "key", nickname, organization}`. `source` is absent when Nexus sent no display fields, and when an activation gets no answer from Nexus and serves the recorded bundle.
- `GET /api/v1/me` adds `picture` when the ID token has an `https:` picture claim.

## Capabilities

### New Capabilities

### Modified Capabilities

- `license-access`: the license answer carries the source of the license.
- `local-server`: `ready` of `GET /api/v1/license` carries `source`, and `GET /api/v1/me` gives `picture`.

## Impact

- `src/modules/license/nexus.ts`, `src/modules/license/gate.ts`, `src/server/routes/license.ts`, `src/api/license.ts`.
- `src/modules/auth/whoami.ts`, `src/server/routes/machine.ts`, `src/api/machine.ts`.
- The wire of the local server gets optional fields only. No new Nexus route, and the CLI token keeps the scope `read:license`.

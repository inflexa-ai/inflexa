# Proposal

## Why

`inflexa gui` signs a browser in and opens `/gui/`, but `/gui/` serves a placeholder page. Inflexa Pro is the licensed web app, and this repository is open source, thus the release cannot embed it (#754, #642). The server must get Inflexa Pro from Nexus for a caller with a license, and serve it at `/gui/`. A caller with a license is a signed-in user with a seat, or a person with a license key.

## What Changes

- New module `src/modules/license/`. It owns the calls to the license routes of Nexus and the license key file (mode `0600`). It also owns the install ID, the record of the last license answer, and the bundle download (SHA-256 compare, extract to `<data>/gui/<version>/`).
- New baked variable `INFLEXA_API_ORIGIN` in `bakedEnv`. The release workflow passes the repository variable of the same name.
- The device flow requests the scope `read:license` too.
- `INFLEXA_AUTH0_AUDIENCE` is already `https://api.inflexa.ai` in `.env.example` and in the repository variable. This change does not change it.
- `/gui/` serves the activation page while the server has no usable bundle: the person signs in with the device flow, or enters a license key. The page reads its state from new routes under `/api/v1/license`, thus only a signed-in browser sees a device code. The page shows a link to the verification page and does not open it by itself, because a popup blocker stops an open after a fetch.
- With a licensed credential and a bundle, `GET /gui/*` serves the bundle. A file of the bundle gets its content type, `nosniff`, and a cache rule. Each other path under `/gui/` gets `index.html`, with a `Content-Security-Policy`. A path that leaves the bundle gets 404.
- While a browser session exists, the server asks Nexus one time each day. `licensed: false`, a key that Nexus refuses with 401, or no credential ends each browser session. With no answer from Nexus, the GUI continues until 10 days after the last licensed answer.
- `inflexa auth logout` also deletes the license key.
- **BREAKING** for the spec only: the placeholder page requirement goes. A server with no license shows the activation page.

## Capabilities

### New Capabilities
- `license-access`: how the CLI proves a license to Nexus and gets Inflexa Pro. It holds the credentials and their files, the install ID, and the calls to Nexus. It also holds the bundle download, the daily license question, and the offline limit.

### Modified Capabilities
- `local-server`: `/gui/` serves the activation page or the bundle in place of the placeholder page, and the server gets the `/api/v1/license` routes of the activation page.
- `auth-session`: the device flow requests `read:license`.
- `auth-commands`: `inflexa auth logout` also deletes the license key.

## Impact

- Code: `src/modules/license/` (new), `src/server/routes/gui.ts`, `src/server/routes/license.ts` (new), `src/server/app.ts`, `src/server/browser_session.ts`, `src/api/license.ts` (new), `src/modules/auth/auth.ts`, `src/modules/auth/logout.ts`, `src/lib/env.ts`.
- CI: `.github/workflows/release.yml` passes `vars.INFLEXA_API_ORIGIN`. `scripts/build.ts` refuses a build with a baked variable that is not set.
- Systems: Nexus (license routes), the bundle bucket through a presigned URL, Auth0 (`read:license`).
- No new dependency: `Bun.Archive` extracts the bundle, `Bun.CryptoHasher` gives the SHA-256.
- The TUI does not call Nexus. Only `/gui/`, the license routes, and the daily check with a browser session do.

# Tasks

## 1. Configuration and the device flow

- [x] 1.1 Add `nexusUrl: process.env.INFLEXA_API_ORIGIN` to `bakedEnv`, the value to `.env.example`, and `INFLEXA_API_ORIGIN: ${{ vars.INFLEXA_API_ORIGIN }}` to the build step of `release.yml`. Proof: `bun run typecheck`, and `bun scripts/build.ts` with no value names `INFLEXA_API_ORIGIN`.
- [x] 1.2 Add `read:license` to `AUTH_SCOPE`. Proof: a test reads the `scope` field of the device-code request.

## 2. The license module

- [x] 2.1 `modules/license/store.ts`: the key file (`0600`, write and rename, read, delete), the install ID (read, or make one time), and `license.json` (`confirmedAt`, `bundle`). Proof: tests for the mode, the single ID, and a malformed file.
- [x] 2.2 `modules/license/nexus.ts`: the license call and the bundle call of a token or a key, with the install ID and the CLI version headers. The answers are `licensed`, `unlicensed`, `refused`, and `no_answer`. Proof: tests against a fake Nexus for each status.
- [x] 2.3 `modules/license/bundle.ts`: the version and SHA-256 forms, the streamed download with the limit, and the SHA-256 compare. Then the extract to a staging folder, the `index.html` test, the rename, and the delete of the other folders. Proof: tests with a fixture archive, a mismatch, a traversal archive, and an old version.
- [x] 2.4 `modules/license/gate.ts`: the states, the activation, the device flow, a key entry, the 10-day limit, and the daily question with `hasSessions` and `endSessions`. Proof: tests for each state cause in the design, the offline days 3 and 11, the daily question with and without a session, and zero Nexus requests for a server that the TUI uses.
- [x] 2.5 `inflexa auth logout` deletes the key file. Proof: tests for a key with no sign-in, and for no key and no sign-in.

## 3. The server

- [x] 3.1 `BrowserSessionStore` gets `count()` and `clear()`. Proof: a unit test.
- [x] 3.2 `src/api/license.ts` and `server/routes/license.ts`: `GET /api/v1/license`, `POST /sign-in`, `POST /key`. Proof: route tests for the state, one device flow for two posts, an empty key, and no credential.
- [x] 3.3 `server/routes/gui.ts`: the activation page with its CSP, and the bundle rules (deep link, traversal 404, content type, `nosniff`, the cache rules, the CSP with the hashes of the inline scripts of `index.html`). Proof: route tests for each scenario of the `local-server` delta.
- [x] 3.4 Connect the gate in `app.ts`: one gate for each app from `AppOpts.license`, with the session store of the app. The gate starts its hourly timer with `unref` at its first activation. Proof: `bun run typecheck`, and a run of the dev server with a fixture bundle and a fake Nexus.
- [x] 3.5 Change the bullet about `/gui/` in `cli/CLAUDE.md`. Proof: the bullet names the activation page and `modules/license/`.

## 4. Integration

- [x] 4.1 Run the product path with the dev server of the slot, a local fixture bundle, and a fake Nexus: the activation page, a key, the download, the serve of `/gui/`, and a deep link. Record the result in the report of the lane.
- [x] 4.2 Run `bun run lint`, `bun run typecheck`, and the tests of the changed packages.

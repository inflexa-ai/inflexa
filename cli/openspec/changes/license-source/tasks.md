# Tasks

## 1. The source of the license

- [x] 1.1 Add `LicenseSource` to `src/api/license.ts`, and the optional `source` to the state `ready`. Make sure that `bun run typecheck` passes.
- [x] 1.2 Parse the display fields in `checkLicense` (`src/modules/license/nexus.ts`), and give `licensed` its optional source. Make sure that the nexus tests show each source, an older answer, and a bad display field.
- [x] 1.3 Carry the source through the gate (`src/modules/license/gate.ts`) into each `ready` state of a licensed answer (`GateState` `ready` gets `source?`), and refresh it in the daily question. Make sure that the gate tests show the source, the offline `ready` with no source, the refresh, a daily answer with no source, and a daily question with no answer that keeps the source.
- [x] 1.4 Copy `source` in `licenseState` (`src/server/routes/license.ts:96-97`). Make sure that a route test shows `ready` with each source and with none.

## 2. The picture

- [x] 2.1 Add `picture` to the claim schema (`src/modules/auth/whoami.ts`), to `MeView` (`src/api/machine.ts`), and to `GET /api/v1/me` (`src/server/routes/machine.ts`). Make sure that route tests show `/me` with a picture, with none, and with a picture that is not `https:`. Make sure that a test of `decodeIdTokenClaims` shows that a bad `picture` keeps `email`.

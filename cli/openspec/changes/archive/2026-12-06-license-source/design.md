# Design

## Context

`checkLicense` (`src/modules/license/nexus.ts:89`) parses only `{licensed}` (`licenseSchema`, `nexus.ts:83`). The gate (`src/modules/license/gate.ts`) turns a licensed answer into the state `ready` through `bundleFor`, and `licenseState` (`src/server/routes/license.ts:91`) writes the wire state. `GET /api/v1/me` (`src/server/routes/machine.ts:143`) reads the claims through `decodeIdTokenClaims` (`src/modules/auth/whoami.ts:66`). The Auth0 scope already holds `profile` (`src/modules/auth/auth.ts:16`), thus the ID token carries `picture`.

## Goals / Non-Goals

**Goals:** carry the display fields from Nexus to the wire state `ready`, and the picture claim to `/me`.

**Non-Goals:** keep the source in `license.json`. Pick an organization. Show the source or the picture in the TUI.

## Decisions

- **The licensed answer carries an optional source.** `LicenseAnswer` `licensed` gets `source?: LicenseSource`, and the gate passes it through `Asked` into each `ready` state that a licensed answer makes. `GateState` `ready` (`gate.ts:24-25`) gets `source?`, and `licenseState` (`src/server/routes/license.ts:96-97`) copies it to the wire. One type `LicenseSource` lives in `src/api/license.ts`, and the module imports it, the same as `LicenseState` today.
- **A bad display field drops the source, not the license.** The schema reads `licensed` strictly. The display fields parse with `.catch(undefined)`. Thus a Nexus bug in a name cannot lock a person out. A bad element drops the whole field, and an empty `organizations` list gives no source. An empty `id`, `name`, or `nickname` drops the source, the same as an empty claim of `/me`. An `id` is any other string, because a check of the UUID form would drop the source when Nexus changes the form. The alternative, `no answer` for a bad field, makes a cosmetic fault into a lost GUI.
- **The key source needs the nickname and the organization.** The contract sends the two together, and Nexus keeps a nickname that is not null and not empty (nexus `sql/migrations/20261130202617_iam_license_keys.up.sql:24`). When one is absent, the answer has no key source.
- **No source with no Nexus answer at activation.** An activation with no answer (`offline` in `src/modules/license/gate.ts`) gives `ready` with no source. A daily question with no answer inside the offline limit keeps the state `ready` and its source, because the source came from a licensed answer of this server run. The alternative, a source in `license.json`, adds a stored field and a migration of the record for a cosmetic value, and a stored name can be stale for 10 days.
- **The daily question refreshes the source.** A licensed daily answer replaces the source of the `ready` state. Thus a renamed organization or a new nickname shows within a day, with no new call.
- **`picture` accepts an `https:` URL only.** The claim schema reads `picture` as a URL with the `https` protocol, with `.catch(undefined)`. Thus a bad claim drops only the picture, and the other claims still decode. The UI puts the value in an `img` element, and an `https:` URL is the only form that Auth0 gives.

## Risks / Trade-offs

- [A server that starts offline shows no source for up to 10 days] → The UI must show the sidebar with no source. The contract already makes `source` optional.
- [Nexus sends more fields later] → zod strips the unknown fields, thus the wire gets only the contract fields.

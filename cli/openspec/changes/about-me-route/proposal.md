# Proposal

## Why

Inflexa learns the preferences of a person from the chats. The local app does not show them, because the local server has no route for them.

## What Changes

- New route `GET /api/v1/about-me`: the active preferences of the local person, the newest first, in pages.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `local-server`: what Inflexa knows about the person.

## Impact

- `src/server/routes/about_me.ts` and `src/api/about_me.ts` (new), and `src/server/app.ts`.
- `API_VERSION` stays, because the route is new.

# Proposal

## Why

A sign-out does not take the refresh lock. Thus a refresh that is in progress can write the sign-in back after `inflexa auth logout`, after the sign-out of the GUI, or after the account switch (issue #1000). Also, the session layer reads the body of each Auth0 answer with no size limit, and the error detail of a malformed answer carries the raw body to the CLI and to the activation page.

## What Changes

- The sign-out loads, revokes, and deletes the stored sign-in under the refresh lock. A refresh that waits on the lock then finds no sign-in, and a refresh that holds the lock ends before the sign-out reads the token. Thus the sign-out revokes the current refresh token, not a rotated one.
- A sign-out that cannot take the lock keeps the sign-in and reports a failure. It does not delete without the lock, because that is the race.
- The session layer reads each Auth0 answer (device code, token poll, refresh, revoke) through the bounded stream reader `readPrefix`, at most 64 KiB, under the request timeout. A larger answer is a typed failure.
- An error detail names the Auth0 `error_description`, its `error` code, or the HTTP status, never the raw body.

## Capabilities

### New Capabilities

### Modified Capabilities

- `auth-session`: the refresh lock also covers the sign-out, the Auth0 answers are read with a size bound, and a malformed answer gives its status, not its raw body.
- `auth-commands`: the logout revokes and deletes under the refresh lock, and fails with the sign-in kept when it cannot take the lock.

## Impact

- `src/modules/auth/auth.ts`: `postForm` reads the bounded body, and the lock helper is shared.
- `src/modules/auth/logout.ts`: `deleteStoredSignIn` runs under the lock when a sign-in is stored. Its signature stays, and `SignOutOutcome.signedIn` becomes `signIn`.
- No new dependency, no wire change, no configuration change.

## ADDED Requirements

### Requirement: Sign-out under the refresh lock

The deletion of the stored sign-in SHALL hold the same cross-process lock as the refresh, from the load of the stored tokens through the revocation to the deletion of `auth.json`. Thus a refresh that is in progress ends before the sign-out reads the refresh token, and a refresh that waits finds no sign-in. A sign-out that finds no stored sign-in SHALL take no lock. A sign-out that cannot take the lock SHALL keep `auth.json` and SHALL report a typed failure.

#### Scenario: A refresh ends after a sign-out starts

- **WHEN** a refresh holds the lock and waits for Auth0, and a sign-out starts in the same moment
- **THEN** the sign-out waits for the refresh, revokes the rotated refresh token that the refresh saved, and deletes `auth.json`, and `auth.json` does not exist afterward

#### Scenario: A refresh waits on a sign-out

- **WHEN** a sign-out holds the lock, and a different process finds its access token near expiry
- **THEN** that process waits, re-reads the stored tokens, finds none, and gets `not_authenticated` with no refresh request

#### Scenario: No stored sign-in

- **WHEN** a sign-out runs and `auth.json` does not exist
- **THEN** it takes no lock, makes no file or folder, and reports that no sign-in was stored

#### Scenario: The lock is not free

- **WHEN** a sign-out cannot take the lock within the lock wait
- **THEN** `auth.json` stays and the sign-out reports a failure

### Requirement: Bounded Auth0 answers

The session layer SHALL read the body of each Auth0 answer (device code, token poll, refresh, and revocation) with a size bound of 64 KiB and under the request timeout. An answer past the bound, or a body that does not end before the timeout, SHALL give the typed failure of the operation. The token poll SHALL count such an answer as one transient failure of its retry budget, the same as a network fault. An Auth0 call SHALL follow no redirect, because a redirect posts the form again, with the token, to an origin that the call did not name. A failure detail SHALL name the bound or the timeout, and SHALL NOT carry the body.

#### Scenario: A large token answer

- **WHEN** the token endpoint answers a refresh with a body larger than 64 KiB
- **THEN** the refresh returns `refresh_failed`, the read stops at the bound, the detail carries no part of the body, and `auth.json` does not change

#### Scenario: A token answer with no end

- **WHEN** the token endpoint sends a body that never ends
- **THEN** the refresh returns `refresh_failed` at the bound or at the request timeout, and the detail carries no part of the body

#### Scenario: A redirect

- **WHEN** an Auth0 endpoint answers a call with a redirect
- **THEN** the call does not follow it and returns the typed failure of the operation

#### Scenario: An answer at the bound

- **WHEN** the token endpoint answers a refresh with a valid token body of exactly 64 KiB
- **THEN** the refresh succeeds

## MODIFIED Requirements

### Requirement: Transparent access token refresh

`getValidAccessToken()` SHALL be the sole public read path for the access token. It SHALL return the stored token when it has more than 60 seconds of validity left; otherwise it SHALL exchange the refresh token via `POST /oauth/token` with `grant_type=refresh_token` and persist the full response — including the newly rotated refresh token — before returning the new access token. Because refresh tokens rotate, refreshes SHALL be serialized across concurrent processes by a cross-process advisory lock, and a process that waited on the lock SHALL re-read the stored token and reuse it when it is now valid rather than presenting its own already-rotated refresh token (which would trip Auth0 reuse-detection and revoke the grant family). The lock SHALL record its holder process, and a contender SHALL reclaim it only when that process is gone, never for the age of a live holder, because a holder that sleeps with the machine is alive. A lock file that holds no holder record SHALL be reclaimed when it is older than the bounded lifetime of a holder. A save of the refreshed tokens SHALL make sure, right before it writes `auth.json`, that the lock still holds its record; a refused save SHALL return `refresh_failed` and SHALL revoke the rotated refresh token, best-effort.

#### Scenario: Token still valid

- **WHEN** the stored access token expires more than 60 seconds from now
- **THEN** it is returned with no network request

#### Scenario: Token expired, refresh succeeds

- **WHEN** the stored access token is within 60 seconds of expiry and the refresh request succeeds
- **THEN** the new access token is returned and `auth.json` now contains the new access token, new expiry, and the rotated refresh token from the response

#### Scenario: Refresh fails

- **WHEN** the refresh request is rejected (revoked, expired by inactivity, or reuse-detected)
- **THEN** a typed `refresh_failed` error is returned whose message tells the user to run `inflexa auth login`

#### Scenario: Never logged in

- **WHEN** `getValidAccessToken()` is called with no stored tokens
- **THEN** a typed `not_authenticated` error is returned

#### Scenario: Concurrent refresh across processes

- **WHEN** two inflexa processes both find the stored access token within 60 seconds of expiry at the same time
- **THEN** one acquires the refresh lock and rotates the token while the other waits, and the waiter then re-reads the freshly persisted token and returns it without a second refresh request — so the rotated refresh token is never replayed and the grant family is not revoked

#### Scenario: Crashed lock holder

- **WHEN** a refresh lock file is left behind by a process that died mid-refresh
- **THEN** a later refresh or sign-out reclaims the lock at once, because its holder process is gone, rather than waiting forever or failing

#### Scenario: A holder that sleeps

- **WHEN** a refresh holds the lock and waits for Auth0 past the bounded lifetime of a holder (the machine sleeps), and a sign-out starts
- **THEN** the sign-out does not reclaim the lock of the live holder: it waits, then revokes the rotated refresh token that the refresh saved, and deletes `auth.json`

#### Scenario: A refresh loses its lock

- **WHEN** a refresh waits for Auth0, and a reclaim takes its lock and a sign-out deletes `auth.json`
- **THEN** the refresh does not write `auth.json`, revokes the rotated refresh token, returns `refresh_failed`, and leaves no token file on disk

### Requirement: Schema-validated JSON boundaries

Every JSON payload entering the auth layer from outside the process SHALL be validated against a zod schema before any field is used: Auth0 wire responses (device-code, token, error bodies), the stored `auth.json`, and decoded ID-token claims. TypeScript types for these shapes SHALL be derived from their schemas (`z.infer`), and validation failure SHALL map to the operation's typed error — never an exception or a blindly cast object. An error detail SHALL carry the `error_description` of Auth0, else its `error` code, else the HTTP status, and SHALL NOT carry the raw body, because a page and a log show the detail. A body that does not parse gives its HTTP status.

#### Scenario: Malformed Auth0 response

- **WHEN** an Auth0 endpoint returns a body that does not match the expected wire schema
- **THEN** the operation returns its typed failure carrying the HTTP status, and the detail carries no part of the body

#### Scenario: Malformed stored token file

- **WHEN** `auth.json` exists but fails schema validation (e.g. a field has the wrong type)
- **THEN** loading returns a `token_read_failed` error stating the file is malformed

#### Scenario: Unknown ID-token claims are ignored

- **WHEN** a stored ID token carries claims beyond `sub`/`email`/`name`
- **THEN** decoding succeeds and the extra claims are stripped

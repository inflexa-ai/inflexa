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

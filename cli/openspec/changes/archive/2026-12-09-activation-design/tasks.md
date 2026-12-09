# Tasks

## 1. The state

- [x] 1.1 Add the optional fields to `LicenseState`: `keyRefused`, `email`, `license`, and the `download` of `failed`. Done when: the type check passes.
- [x] 1.2 Set the fields in the gate, with the email from `SignInOpts.email`. Done when: gate tests show each field, and no field where the state does not have it.

## 2. The page

- [x] 2.1 Draw frames 2a to 2d and 3a to 3c. Done when: a screenshot of each state matches its frame.
- [x] 2.2 Open the sign-in page in a new tab at the click, and keep the typed key. Done when: page tests find the calls.

## 3. Verification

- [x] 3.1 Run the tests of the license module and the license routes. Done when: they pass.
- [ ] 3.2 Do a test by hand of "Sign in with another account" with a real Auth0 sign-in. Done when: the proof says what the Auth0 page showed. Not done: the user accepted the risk on 2026-12-09.

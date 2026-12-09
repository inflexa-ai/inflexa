# Proposal

## Why

On 2026-12-09, the user approved the Claude Design of the first start. Frames 2a to 2d show the activation page, and frames 3a to 3c show the license check and the download of Inflexa Pro (issue #991). The page and the license state must give what these frames show.

## What Changes

- 2a: the page has the layout of the frame, with an "OR" line between the two choices.
- 2b: during the sign-in, the page shows "Waiting for the sign-in" and a link that opens the sign-in page again. The click on "Sign in" opens the sign-in page in a new tab.
- 2c: a key that Nexus refuses shows an error below the key field, and the field keeps the key.
- 2d: for an account with no seat, the page names the email of the account. The button "Sign in with another account" uses the new route `POST /api/v1/license/switch-account`, which deletes the sign-in, keeps the browser session while no GUI is served, and starts the device flow.
- 3a and 3b: during the download, the page shows "License active" with the email of the account, or the nickname of the license key.
- 3c: a download that stops shows the bytes that arrived, the total, and "Try again". The next download starts from byte 0.
- The license state gives the email, the account of the license, the refused key, and the bytes of a stopped download.

## Capabilities

### New Capabilities

### Modified Capabilities

- `local-server`: the activation page obeys frames 2a to 2d and 3a to 3c, and the license state gives the fields that the frames show.

## Impact

- `src/api/license.ts`: new optional fields on `signed_out`, `unlicensed`, `checking`, and `failed`.
- `src/modules/license/gate.ts`: the gate sets these fields. `SignInOpts` gets `email`.
- `src/server/routes/license.ts`: the production `email` is `currentUserEmail`.
- `src/server/routes/gui.ts`: the page script and style.

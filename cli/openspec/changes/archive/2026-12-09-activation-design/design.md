# Design

## Context

The approved frames are in the Claude Design project of the first start. The gate holds the state of the page, and the page draws each state from `GET /api/v1/license`. The page loads no file.

## Goals / Non-Goals

**Goals:**

- Each state of frames 2a to 2d and 3a to 3c comes from the license state, with no other request.

**Non-Goals:**

- A download that continues from the byte where it stopped. The bundle download deletes the partial archive at each failure, and a decision of 2026-12-09 keeps the restart from byte 0.
- The frame 1a (the icon).

## Decisions

- The email comes from the ID token of the stored sign-in, through `currentUserEmail`. The gate gets it through `SignInOpts.email`, because the gate does not import the Auth0 module.
- For a license key, the account of `license` is the nickname that Nexus gives. A key has no email.
- `signed_out` gets `keyRefused: true` only for a refused key. Thus the page puts that notice below the key field, and each other notice stays above the choices.
- `failed` gets `license` and `download` only when the download stopped after its first byte. A failure before the first byte, a failed integrity check, and a bundle over the byte limit stay a plain `failed`. The byte limit has its own `BundleError` type, `too_large`, because "Try again" cannot help it.
- `unlicensed` gets `byKey: true` for a license key. A key has no email, and the button then says "Sign in": the route deletes the key, because a key wins over the signed-in user.
- The new fields are optional, the same as `download`. Thus each state that existed before has the same JSON.
- A browser blocks a tab that a script opens after an `await`. Thus the click on "Sign in" opens a blank tab at once, and the page sets its address when the device code arrives. The link "Open it again" opens the address of the state.
- "Sign in with another account" sends `POST /api/v1/license/switch-account` (decision of 2026-12-09). A sign-out ends each browser session, thus a sign-in after it from the same page gets 401. The new route deletes the sign-in and the key like a sign-out, keeps the sessions, and starts the device flow. It works only in `unlicensed`: no GUI is served then, and none is served before a new credential gets a licensed answer. When an activation served the GUI during the delete, the switch ends the sessions, the same as a sign-out. The device flow sends no `prompt=login`, thus the Auth0 page decides if the person can pick another account. A test by hand records what it shows.
- The bar is a `div` with `role="progressbar"`, because a `<progress>` element with no value has no style that obeys the frame.

## Risks / Trade-offs

- The page does not show the code of the device flow. The address of the sign-in page carries the code, and Auth0 shows it for the confirmation.
- When a browser blocks the new tab, the text "the browser tab that opened" is not true. The link "Open it again" is the remedy.

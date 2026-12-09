# Proposal

## Why

A test of a fresh install (issue #991) showed two faults on the activation page. The page has a "Sign in" button, a line, and a license key form, but the layout does not show two choices. In the `checking` state, the download of the bundle of Inflexa Pro takes time, and the page shows no progress. The page also tells the person to run a terminal command, which a GUI must not do.

## What Changes

- The activation page puts the word "or" in the middle of the line between the sign-in and the license key form.
- While the server downloads the bundle, the `checking` state gives `download` with the bytes that arrived and the total bytes, when the bucket declared the total.
- During a download, the page shows a progress bar, the bytes, and a text that says that Inflexa downloads Inflexa Pro.
- The text of the page names no terminal command.

## Capabilities

### New Capabilities

### Modified Capabilities

- `local-server`: the activation page shows the "or" line, the progress of the download, and no terminal command. The `checking` state of the license routes gives the progress of the bundle download.

## Impact

- `src/api/license.ts`: the `checking` state gets an optional `download`.
- `src/modules/license/bundle.ts`: `installBundle` reports progress with the `DownloadProgress` events of `src/lib/download.ts`.
- `src/modules/license/gate.ts`: the gate writes the progress into the `checking` state.
- `src/server/routes/gui.ts`: the page script and style.

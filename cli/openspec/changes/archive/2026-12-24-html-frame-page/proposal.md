# Proposal

## Why

The app at `/gui/` shows an HTML file of an analysis in a frame. The file is untrusted. The bundle holds one static page, `html-frame.html`, that puts the file into an inner frame. The scripts of the page must run, and the page must have an origin of its own.

## What Changes

- `/gui/html-frame.html` gets its own fixed headers in place of the `Content-Security-Policy: sandbox` of an HTML file.
- Each other path keeps its headers. The policy of `index.html` stays as it is.

## Capabilities

### Modified Capabilities

- `local-server`: the headers of the page of the frame.

## Impact

- `cli/src/server/routes/gui.ts`. No route and no field changes, thus `API_VERSION` stays.
- The app shows an HTML file only with a server that has this change. A bundle with no such page works as before.

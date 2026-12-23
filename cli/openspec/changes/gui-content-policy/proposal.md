# Proposal

## Why

The page of the licensed app at `/gui/` shows data of an analysis. A complete policy with one default source keeps each kind of content on the origin of the page, and it lists each exception in one place.

## What Changes

- The `Content-Security-Policy` of `index.html` starts with `default-src 'self'`. Each other source is one that the app uses.
- The session cookie of the browser opens an API route for data only, not for a script, a worker, or a style.
- **Visible:** the profile photo of the signed-in person is on another host. The app shows the initials in its place.

The images of the files of an analysis come from the file route of the same origin. The images of a notebook and the previews of an SVG are `data:` URLs, and the image viewers draw from `blob:` URLs. They still show.

## Capabilities

### Modified Capabilities

- `local-server`: the policy of the page of the bundle, and the use of the session cookie.

## Impact

- `cli/src/server/routes/gui.ts` and `cli/src/server/app.ts`. No route and no field changes, thus `API_VERSION` stays.

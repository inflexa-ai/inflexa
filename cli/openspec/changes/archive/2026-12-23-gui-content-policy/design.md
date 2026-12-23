# Design

## Decisions

**One fixed policy.** The default is the origin of the page. The other sources come from the build of the app:

- `style-src 'unsafe-inline'`: the components of the app write style elements and style attributes at run time, thus no hash can name them.
- `img-src data: blob:`: the images of a notebook and the drawn diagrams are `data:` URLs, and the image viewers draw from `blob:` URLs.
- `font-src data:`: the build puts a small font of the formulas into the style sheet.
- `connect-src`, `frame-src`, and `media-src` have no line, because the default covers what the app uses. `worker-src` has no line, because it falls back to `script-src`, which holds the origin of the workers of the app.

**`form-action`, `base-uri`, and `frame-ancestors` have a line.** They do not fall back to `default-src`. The app has no `<base>`, and its forms send their data with `fetch`, thus `base-uri` and `form-action` are `'none'`.

**No exception for the profile photo.** An exception needs the host of the photo in the policy, thus a policy for each request. A photo host that redirects to a different host still fails, because the browser checks each redirect. The app shows the initials when a photo does not load.

**`GET /api/v1/me` keeps `picture`.** Other clients can read it.

**The cookie rule is in the credential check.** `'self'` in the policy covers the origin, which also has the API. One test of `Sec-Fetch-Dest` in the credential check covers each route, thus no file route needs its own list of types. The check lists what it accepts, thus a later destination of a browser gets no answer.

## Risks

- A later version of the app that needs a new source breaks at that place. The policy must then change in the same release.

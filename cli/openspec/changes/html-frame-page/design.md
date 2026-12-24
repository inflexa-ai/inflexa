# Design

## Decisions

**One constant for one path.** `serveFile` already lets a caller replace its default headers, on a 304 too. Thus the route gives the headers for exactly the one segment `html-frame.html`, and no other code changes. A page with `script-src 'unsafe-inline'` at a different path would be a hole in the app, thus the test is on the full path and not on the file name.

**The decoded segments decide.** A double `/`, a last `/`, an encoded letter, and a query name the same file, and they get the same headers. A name with other letter cases, on a disk that ignores the case, gets the plain `sandbox`, and the page does not run.

**`sandbox allow-scripts` with no `allow-same-origin`.** The page has an origin of its own, in the frame and alone in a tab. Thus its scripts reach no storage and no API of the app.

**`frame-ancestors 'self'`.** Only the app can hold the page in a frame. The `default-src 'self'` of the app covers the frame.

**No `base-uri`.** The page puts `<base href="about:srcdoc">` into the inner frame, and that frame inherits the policy. `base-uri 'none'` would refuse the element.

**No `Cross-Origin-Opener-Policy`.** A browser refuses to open a page alone that has an opener policy and `sandbox`.

**`no-cache`.** The name of the page has no hash, and the page must fit the code of the app.

## Risks

- A script of a file that the person lets run can open a WebRTC connection. No header stops it. The app runs the scripts of a file only after a click of the person.
- The build of the app holds the same policy. The two must change together.

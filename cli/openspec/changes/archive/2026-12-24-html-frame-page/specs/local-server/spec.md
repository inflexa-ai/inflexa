# local-server

## ADDED Requirements

### Requirement: The page of the frame for HTML files has its own headers

The bundle can hold the page `html-frame.html` at its root. The app shows an untrusted HTML file of an analysis in this page. `/gui/html-frame.html` MUST give the file of the bundle byte for byte. Its responses to `GET` and `HEAD` with status 200, 206, and 304 MUST carry exactly these values:

- `Content-Security-Policy: sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob: data:; style-src 'unsafe-inline' blob: data:; img-src blob: data:; font-src blob: data:; media-src blob: data:; worker-src blob: data:; form-action 'none'; frame-ancestors 'self'`
- `X-Content-Type-Options: nosniff`
- `Referrer-Policy: no-referrer`
- `X-DNS-Prefetch-Control: off`
- `Cache-Control: no-cache`

The policy MUST NOT hold `allow-same-origin`, thus the page has an origin of its own. The responses MUST NOT carry `X-Frame-Options`, `Cross-Origin-Opener-Policy`, or a second `Content-Security-Policy`. These headers MUST apply to this one path only. Each other HTML file of the bundle, except `index.html`, keeps `Content-Security-Policy: sandbox`.

#### Scenario: The page of the frame

- **WHEN** a browser requests `/gui/html-frame.html`, and the bundle has this file
- **THEN** the response has status 200, the bytes of the file, `Content-Type: text/html; charset=utf-8`, and the headers of this requirement

#### Scenario: The page of the frame did not change

- **WHEN** a browser requests `/gui/html-frame.html` with the current `ETag` in `If-None-Match`
- **THEN** the response has status 304 and the headers of this requirement

#### Scenario: A different form of the path

- **WHEN** a browser requests the page with a double `/`, a last `/`, an encoded letter, or a query
- **THEN** the response is the page of the frame with the headers of this requirement

#### Scenario: A different HTML file

- **WHEN** a browser requests a different HTML file of the bundle, for example `/gui/docs/html-frame.html`
- **THEN** the response has `Content-Security-Policy: sandbox`

#### Scenario: A bundle with no page of the frame

- **WHEN** a browser requests `/gui/html-frame.html`, and the bundle has no such file
- **THEN** the response is `index.html` with its own policy, which has `frame-ancestors 'none'`

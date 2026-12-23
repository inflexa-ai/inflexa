# local-server Specification

## MODIFIED Requirements

### Requirement: The bundle responses carry the cache rule and the policy of the page

A file of the bundle under `/gui/assets/` has a hash in its name. It MUST get `Cache-Control: public, max-age=31536000, immutable`. Each other file and `index.html` MUST get `Cache-Control: no-cache`. `index.html` MUST get a `Content-Security-Policy` whose `default-src` is `'self'`, thus the page loads content of its own origin only. The policy MUST also permit each inline script of `index.html` by its SHA-256.

The `script-src` of the policy MUST hold `'wasm-unsafe-eval'`, because the page highlights code with a WebAssembly module. This source lets the page compile WebAssembly. It does not let the page run a text as JavaScript. The policy MUST NOT hold `'unsafe-eval'`.

The policy MUST add only the sources that the app uses: `'unsafe-inline'` for styles, `data:` and `blob:` for images, and `data:` for fonts. The policy MUST hold `object-src 'none'`, `base-uri 'none'`, `form-action 'none'`, and `frame-ancestors 'none'`. The images of the files of an analysis come from the file route of the same origin. The photo of the person (`picture` of `GET /api/v1/me`) is on another host, thus the page shows its fallback for the photo.

#### Scenario: A hashed asset

- **WHEN** a browser requests `/gui/assets/index-a1b2.js`
- **THEN** the response has `Cache-Control: public, max-age=31536000, immutable`

#### Scenario: The page

- **WHEN** a browser requests `/gui/`
- **THEN** the response has `Cache-Control: no-cache` and a `Content-Security-Policy` with `default-src 'self'` and `script-src 'self' 'wasm-unsafe-eval'`

#### Scenario: The page holds no credential

- **WHEN** a browser requests `/gui/` with the session cookie of the server
- **THEN** the request carries no cookie, because the cookie has `Path=/api`, and the page holds no token

#### Scenario: Content of another host

- **WHEN** the page asks for an image, a style, a font, a frame, or a connection of another host
- **THEN** the browser refuses it, because the policy names no other host

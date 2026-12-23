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

### Requirement: A browser signs in with a one-time link

The server MUST let a browser sign in with a one-time link and a session cookie. Then each tab of the server origin can use the API, and no page script holds the bearer token.

- `POST /api/v1/session/nonce` MUST need the bearer token. A request that has only a session cookie MUST get 403 `forbidden`. The route MUST answer 201 with `{nonce, expiresAt}`. The nonce MUST be random, MUST work one time, and MUST expire 60 s after the server makes it.
- `GET /api/v1/session?nonce=<nonce>&next=<path>` MUST need no bearer token and no cookie. Only the method `GET` on exactly the path `/api/v1/session` gets this exception.
- The sign-in route MUST read `next` first. An absent `next` MUST mean `/gui/`. A `next` that is not a path of the server origin MUST get 400 `validation_error`, and the nonce MUST stay usable. A path of the server origin holds only the printable ASCII characters from `!` to `~`. It starts with `/`, its second character is not `/`, and it holds no `\`.
- Then the sign-in route MUST read the nonce. An absent, empty, unknown, used, or expired nonce MUST get 401 `unauthorized`, with a message that tells the person to run `inflexa gui` again. A valid nonce MUST be used up. The server MUST make a new random session secret, set it as the session cookie, and answer 303 with `Location: <next>` and `Cache-Control: no-store`.
- The session cookie MUST hold the session secret, never the bearer token. It MUST be `HttpOnly`, `SameSite=Strict`, and `Path=/api`, and it MUST have no `Max-Age` and no `Expires`. The secret MUST be 32 random bytes in hex. Its name MUST be `inflexa_session_<port>`, where `<port>` is the port that the server bound. Cookies ignore the port, thus the production server and the dev server on one host keep separate cookies. A request that no socket carried, an `app.request()` call of a test, uses the name `inflexa_session`.
- The server MUST keep the nonces and the sessions in memory only. It MUST keep the SHA-256 digest of each nonce and of each session secret, and never the nonce or the secret. It MUST find a presented nonce or secret by its digest.
- The server MUST keep at most 32 nonces that are not used, and at most 32 sessions. Before it counts the nonces, it MUST remove each expired nonce. When a new nonce or session goes past the limit, the one of that kind that the server made first MUST go.
- A session cookie MUST be accepted only when the `Sec-Fetch-Site` header is `same-origin` or `none`. `SameSite=Strict` does not separate the ports of one host, thus this rule refuses a page of a different local port. The Host check accepts each loopback port, thus a request with no `Sec-Fetch-Site` header cannot prove its page either. For a request with no header or a different value, the server MUST ignore the cookie. The bearer token does not depend on this header. Thus such a request with no bearer token gets 401 `unauthorized` with the message for a missing token.
- A session cookie MUST be accepted only when the `Sec-Fetch-Dest` header is `empty`, or when the method is GET and the header is `document`, `iframe`, `image`, `audio`, or `video`. For a request with no header or a different value, the server MUST ignore the cookie. The API gives data to the page, never code or a style of the page.
- A request whose session cookie names an unknown session MUST get 401 `unauthorized`, with a message that tells the person to run `inflexa gui` again. After a restart, the server knows no old session. Thus each old cookie gets this answer.

#### Scenario: The bearer token gets a nonce

- **WHEN** a client sends `POST /api/v1/session/nonce` with the bearer token
- **THEN** the server answers 201 with a nonce and the time at which it expires

#### Scenario: A session cookie cannot get a nonce

- **WHEN** a browser sends `POST /api/v1/session/nonce` with a valid session cookie and no `Authorization` header
- **THEN** the server answers 403 `forbidden`

#### Scenario: The sign-in link sets the cookie and moves to the page

- **GIVEN** a nonce that the server made 10 s ago
- **WHEN** a browser opens `/api/v1/session?nonce=<nonce>&next=/gui/`
- **THEN** the server answers 303 to `/gui/`, and it sets an `HttpOnly`, `SameSite=Strict` cookie named `inflexa_session_<port>` with `Path=/api`

#### Scenario: A nonce works one time

- **GIVEN** a nonce that a browser already used
- **WHEN** a browser opens the sign-in link with the same nonce
- **THEN** the server answers 401 `unauthorized`, and the message names `inflexa gui`

#### Scenario: An expired nonce

- **GIVEN** a nonce that the server made 61 s ago
- **WHEN** a browser opens the sign-in link with that nonce
- **THEN** the server answers 401 `unauthorized`, and it sets no cookie

#### Scenario: A next path of a different origin

- **GIVEN** a valid nonce
- **WHEN** a browser opens the sign-in link with `next=//evil.example/`
- **THEN** the server answers 400 `validation_error`, and the nonce stays usable

#### Scenario: A next path with a control character

- **GIVEN** a valid nonce
- **WHEN** a browser opens the sign-in link with `next=/%09/evil.example`
- **THEN** the server answers 400 `validation_error`, because a browser removes the tab and reads `//evil.example`

#### Scenario: A link with no nonce

- **WHEN** a browser opens `/api/v1/session?next=/gui/`
- **THEN** the server answers 401 `unauthorized`, the message names `inflexa gui`, and the server sets no cookie

#### Scenario: A new sign-in with an old cookie

- **GIVEN** a browser that holds the cookie of a server before its restart
- **WHEN** the browser opens a new sign-in link of the restarted server
- **THEN** the server answers 303, and it sets a new cookie of the same name

#### Scenario: A restart ends each session

- **GIVEN** a browser that signed in, and a server that restarted after that
- **WHEN** the browser sends `GET /api/v1/projects` with its old session cookie
- **THEN** the server answers 401 `unauthorized`, and the message tells the person to run `inflexa gui` again

#### Scenario: A page of a different local port

- **GIVEN** a browser that signed in
- **WHEN** the browser sends a request with the session cookie and `Sec-Fetch-Site: same-site`
- **THEN** the server answers 401 `unauthorized` with the message for a missing token

#### Scenario: The page asks for an API route as code

- **WHEN** the browser sends a request with a valid session cookie, `Sec-Fetch-Site: same-origin`, and `Sec-Fetch-Dest: script` to an API route
- **THEN** the response is 401 `unauthorized`
- **AND** the same request with `Sec-Fetch-Dest: empty` or `image` gets the answer of the route

#### Scenario: A form sends a request to an API route

- **WHEN** the browser sends a POST with a valid session cookie, `Sec-Fetch-Site: same-origin`, and `Sec-Fetch-Dest: document`
- **THEN** the response is 401 `unauthorized`

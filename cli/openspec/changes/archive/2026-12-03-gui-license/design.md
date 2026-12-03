# Design

## Context

See `proposal.md` for the motivation. These facts of the code control the approach:

- `inflexa gui` is an `instance` command. `registerAction` runs `requireServer` before the action (`src/cli/agent_policy.ts`). Thus the command already starts a server when none answers, and it does not change.
- The session cookie has `Path=/api` (`src/server/routes/browser_session.ts`). A request to `/gui/*` never carries it. Thus `/gui/` cannot tell a signed-in browser from a different local page.
- `serveFile` (`src/server/routes/files.ts`) serves a file under a set of roots. It does the real-path test, refuses a final symbolic link, and gives the content type, `nosniff`, an ETag, and ranges.
- The browser sessions live in memory (`src/server/browser_session.ts`).
- The `index.html` of Inflexa Pro holds an inline classic script for the theme at the first paint.

## Goals / Non-Goals

Goals:

- One module, `src/modules/license/`, owns each call to Nexus and each license file of the data folder.
- The server holds the state of the GUI in memory, and the activation page and the bundle routes read it.

Non-goals:

- No Nexus call from the TUI, the boot, or a command other than `/gui/` and the license routes.
- No update of Inflexa Pro without an update of the CLI (see the decision on the bundle route).
- No change to `inflexa gui`, to Nexus, or to Inflexa Pro.

## Decisions

### The module layout

- `modules/license/nexus.ts`: the two calls of a credential (the license and the bundle URL) and their headers. A `NexusOpts` gives the fetch, the base URL, the install ID, and the CLI version, thus a test gives a fake Nexus.
- `modules/license/store.ts`: the files `license-key` (mode `0600`, write and rename), `install-id`, and `license.json` (`confirmedAt`, and the `bundle` with `version` and `cliVersion`).
- `modules/license/bundle.ts`: the download to a file, with a running SHA-256 and a byte limit. Then the extract with `Bun.Archive` into a staging folder, the rename to `gui/<version>/`, and the delete of each other folder.
- `modules/license/gate.ts`: the state machine of the GUI. Its inputs are the files, Nexus, the clock, and two callbacks for the browser sessions: `hasSessions` and `endSessions`. It also gets the sign-in as `SignInOpts`: the access token and the device flow.
- `server/routes/license.ts` makes `DEFAULT_LICENSE_GATE_OPTS`: it adapts `modules/auth` to `SignInOpts`. `modules/auth/logout.ts` imports `modules/license/store.ts`. Thus `modules/license` never imports `modules/auth`, and the modules stay acyclic.
- `buildApp` makes one gate for each app from `AppOpts.license`, with the session store of the app. A test gives a fake Nexus there.

Alternative: put the state machine in `src/server/`. Rejected: the state machine is headless domain logic, and `CLAUDE.md` puts such logic in a module.

### The activation page reads its state through the API

The page is static HTML with one inline script. The script polls `GET /api/v1/license` each 2 s, and it posts to `/api/v1/license/sign-in` and `/api/v1/license/key`. The cookie reaches these routes. Thus only a signed-in browser can see a device code, or enter a key.

Alternative: render the state into the HTML of `/gui/`. Rejected: `/gui/` gets no cookie, so each local page could read the device code. A different local user could then approve the code with their own account.

The page CSP is `default-src 'none'; script-src 'sha256-…'; style-src 'sha256-…'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`. The server computes the two hashes one time from the page text. At each load, the page posts `/api/v1/license/check`, which starts an activation in the states `signed_out`, `unlicensed`, and `failed`. Thus a person tries again with a reload. A `GET /gui/` starts only the first activation, because it carries no credential, and each local process can send it.

The page cannot open the verification page by itself after the fetch, because a popup blocker stops `window.open` after an `await`. It shows the code and a link with `target="_blank"`. The person selects the link.

### The CSP of index.html

`script-src 'self' <hash of each inline script>; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`. The server reads the inline scripts of the served `index.html` with `HTMLRewriter` (each `script` element with no `src`), one time for each bundle folder, and hashes them. Thus the theme script of the first paint runs, and an injected script does not. The other directives stop a plugin, a `<base>` change, and a frame of the GUI in a page of a different origin. They do not affect an app at the top level. The policy does not restrict styles, images, fonts, or workers, because the issue limits only scripts and connections.

### The key wins over the sign-in

A person enters a key on purpose, for this GUI. A stored sign-in can exist for a different reason. Thus the key is the credential when it exists.

### The bundle route is called one time for each CLI version

Nexus records a download for each bundle URL, and it limits a credential to 20 URLs a day. The server restarts often. Thus the server calls the bundle route only when it has no bundle, or when a different CLI version selected the bundle. Nexus does not read the CLI version. The comment of the issue says that the CLI makes the person update the CLI and Inflexa Pro together. This rule does that.

Alternative: call the bundle route at each activation. Rejected: it records a false download at each server start, and the restarts can reach the limit.

### The time of the last licensed answer

`license.json` keeps `confirmedAt`, the time of the last `licensed: true`. A `licensed: false`, a refused credential, and a sign-in that Auth0 refuses each remove it. Thus a person who lost the seat cannot go offline and keep the GUI for 10 days.

### The states and their causes

| State | Cause |
| --- | --- |
| `idle` | no activation after the server start (the routes show it as `checking` and start one) |
| `signed_out` | no key and no stored sign-in, a refused key (the key file goes), or a refused token |
| `signing_in` | a device flow runs. It ends in `checking` after the sign-in, or in `signed_out` with its reason |
| `checking` | an activation runs |
| `unlicensed` | `licensed: false`, or 403 `license_required` from the bundle route |
| `ready` | a licensed answer, or no answer within 10 days, and an installed bundle |
| `failed` | no answer past the limit, a bundle that failed, or a configuration error |

A refresh that did not reach Auth0, or that got a 5xx, counts as no answer (`refresh_failed`). A refresh that Auth0 refused with a 4xx, for example `invalid_grant`, is the new error `refresh_rejected`, and it counts as no credential. `not_authenticated` counts as no credential. An expired, a denied, or a failed device flow goes to `signed_out` with its reason.

### The daily question

The gate starts a timer of one hour at its first activation, with `unref`. The gate asks Nexus when the state is `ready`, a browser session exists, and the last question is 24 hours old. A question with no answer also counts as the last question. A timer is simpler than a check on each request, and it ends the sessions of an idle browser too. A browser on the activation page keeps its session.

### The serve rules

The route decodes each segment of the path. It skips an empty segment, from a trailing `/` or a `//`. It gives 404 for a segment that is `.` or `..`, or that holds `/`, `\`, or NUL. Then `classifyRealPath` decides: a file inside the bundle goes to `serveFile`, an absent path or a folder gets `index.html`, and a path outside gets 404. An absent path under `assets/` gets 404. `serveFile` sets a `sandbox` CSP on `text/html`. The route replaces it with the CSP of the page for `index.html`. A file under `assets/` gets the immutable cache rule, because Vite writes the hashed files there.

### The extract

`Bun.Archive` (Bun 1.4) keeps each entry inside the target folder, and it skips a symbolic link whose target leaves the folder. A test with a link to `/tmp`, an entry under that link, and a link to `../../license-key` holds this property. It needs the bytes in memory. The download limit of 256 MiB bounds them, and the SHA-256 of Nexus proves the bytes before the extract. The server also checks that `index.html` exists at the root of the staging folder before the rename.

## Risks / Trade-offs

- [The CSP blocks a feature of Inflexa Pro, for example WebAssembly outside a worker] → `serveFile` sets a CSP on HTML types only. Thus the workers of Inflexa Pro get no CSP. A run with a real bundle shows each violation in the console.
- [An open Inflexa Pro tab asks for an old hashed asset after an update] → The old folder is gone, so the path gives `index.html`. A reload of the tab fixes it. The data folder stays bounded.
- [The device flow runs in the server process] → A server stop drops a device flow that runs. The person selects the sign-in again.
- [The release has no `INFLEXA_API_ORIGIN` repository variable] → `scripts/build.ts` refuses the build before a tag.
- [`inflexa auth logout` deletes the key, but a running server keeps its state] → The GUI stays until the next daily question. The next activation finds no credential.
- [The extract of a large archive] → The SHA-256 of Nexus proves the archive before the extract, thus only a release of Inflexa can reach `Bun.Archive`. No limit on the extracted size is necessary.

### The files of a build channel

`license.json` and `gui/` are `license.dev.json` and `gui-dev/` for a dev build, the same as `server.dev.json`. A dev server deletes each bundle that it does not serve, and the record names the CLI version. Thus the two channels must not share them. The key and the install ID stay shared.

- [A device flow that the person leaves for a key keeps its poll to Auth0] → The poll ends at the expiry of the code, at most 15 minutes. A late end of the flow does not change a newer state.
- [Two tabs: a load of one tab during the sign-in of the other] → The check of the load can end after the code shows and replace it. The person selects Sign in again. The race needs two tabs in one second.

## Migration Plan

No data migration. A data folder with no license files shows the activation page.

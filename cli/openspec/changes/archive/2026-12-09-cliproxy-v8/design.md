# Design

## Context

Inflexa uses these parts of CLIProxyAPI: the image layout, the legacy `config.yaml` keys, the `--claude-login` and `--codex-login` flags, `GET /v0/management/auth-files`, and four launch-gate calibration points (`compose.ts`). A comparison of each part with the v8.1.18 source and a live v8.1.18 container found these differences:

- v8 reads the new layout (`server.*`, `access.api-keys`, `management`) and the legacy layout. At start, v8 writes the file in place: it hashes the management secret, as v7 did, and it adds `server.server-id`. The quotes of `api-keys` stay.
- `/v0/management/auth-files` is deprecated upstream, but its shape is frozen ("the deprecated v0 shape stays frozen", `auth_files.go`). The live answer has `files` as before.
- The status messages of a failed refresh changed (`sdk/cliproxy/auth/conductor_refresh.go:2745-2825`).
- Three calibration points give the same answers on v7.3.17 and v8.1.18: the 401 body of a bad client key, the empty `/v1/models` before registration, and the `auth_unavailable` error text. The `count_tokens` 404 `not_found_error` needs a real credential: task 4.2 verifies it.
- v7 and v8 exit 0 when a login fails: each `Do*Login` logs the error and returns, and `main` returns 0. A live `--devin-login --no-browser` with no stdin fails and exits 0.

## Goals / Non-Goals

**Goals:**

- The proxy runs v8.1.18, and the Claude and OpenAI sign-ins, the model list, and a chat work on it.
- The dead-login verdict reads the v8 status messages.
- A failed login never reads as a success.

**Non-Goals:**

- The new layout of `config.yaml`. The legacy layout works, and a move of the layout adds risk with no gain.
- The v8 management routes. The v0 route answers, and its shape is frozen.
- The new sign-in providers of v8. The user has a Claude account only, thus no new login gets a real test. Each one also needs a change of the login flow: a device code (Kimi, xAI, Meta, GitHub Copilot), a relay to a callback that binds 127.0.0.1 in the container (Antigravity), or a pasted code (Devin).

## Decisions

### The dead-login set of v8

The v8 refresh code sets these messages for a credential with no valid access token:

| Message | v8 cause | Dead login |
| --- | --- | --- |
| `unauthorized` | the refresh got a 401 | yes |
| `unauthorized (refresh token invalid)` | a terminal refresh error, or an invalid grant with a rejected access token | yes |
| `invalid grant (retrying)` | `invalid_grant`, retried with a backoff | yes |
| `token expired` | each other refresh failure, for example a network error | no |
| `invalid_grant` | a request that got `invalid_grant` | yes |

`invalid grant (retrying)` is the v8 message of the dead Claude login that Inflexa met on v7 as `token expired`. The upstream test of this state uses the Claude answer `invalid_grant: token expired` (`conductor_refresh_disabled_test.go:784`). The proxy retries with a backoff, but the refresh token does not change, thus only a new credential file ends the loop.

In v7, `token expired` also covered `invalid_grant`, thus v7 needed it in the set. In v8, `invalid_grant` has its own message, and `token expired` is a transient failure. Thus `token expired` leaves the set: a network error must not tell the person to sign in again.

Alternative: keep `token expired` in the set. Rejected, because it gives a wrong sign-in prompt on a transient error, and v8 gives a precise message for the real case.

### Success of a login

Each `Do*Login` of the proxy prints `Authentication saved to <path>` when it saved a credential (v7 and v8, each provider). A login succeeds only when the container exits 0, its output has that line, and the named file is a credential that this login saved: a `*.json` name with no leading dot, a regular file in the credential folder, and a stamp (inode, modification time, size) that no credential file had before the login. The proxy saves a file through a temp file and a rename, thus a save always gives a new stamp.

Each part closes one way to a false success:

- The line ties the change to this container. The serving proxy shares the folder and refreshes its credentials there.
- The stamp ties the line to a real save. The callback port is open to each local process, and the proxy prints the `error` parameter of a callback request raw (`internal/auth/claude/oauth_server.go`, then `Claude authentication failed: %v` and exit 0). Thus a caller of the port can put the line into the output, and it can name a file that an earlier login saved. A caller that cannot write the folder (0700) cannot make a new stamp.
- `lstat` reads the stamp also of a file that a rootful engine owns as root with mode 0600, which the host user cannot read. Thus no step reads the content.
- The name must be a plain base name on each platform, with no colon. A Windows `join` reads `\` and `..` in a name as a path, which would leave the folder, and a colon names a drive or an NTFS data stream.
- The stamp is compared with each stamp of before, not with the one of the same spelling. On a file system that ignores case (APFS, NTFS), or through a Windows short name, a different spelling opens an earlier file.
- A read of the folder that fails before the login stops the login. An absent stamp reads as "new", thus a failed read must not give an empty baseline.

The output of the login container is untrusted for the same reason:

- The CLI shows only the authorization request of the provider: the https endpoint, exactly one client id, and exactly one redirect to the callback port, which are constants of the proxy. A caller of the port can print a different URL before the proxy prints its own. With the three values fixed, a grant can return only to the login container.
- Each saved line counts, not only the last one (the last 16 are kept). A caller of the port can print a saved line after the real one.
- The tail of a failed login goes to the terminal and to the GUI. The CLI removes each control character, each format character (for example a bidi override), and each line separator from it, and it keeps at most 2048 characters of a line.

Alternatives:

- The line alone. Rejected: a caller of the callback port can print it.
- A change of the folder alone. Rejected: the serving proxy refreshes its files there.
- The `type` field of the named file. Rejected: a rootful engine writes the file as root with mode 0600, and the host user cannot read it.
- An empty staging folder as the credential folder of the login container, with a move of the new file after the exit. Rejected: the v8 login reads the folder. It merges the metadata of the existing credential of the account, and it removes a legacy credential of the same account (`sdk/auth/manager.go`). In a staging folder, the legacy file stays beside the new one, and the proxy then serves two credentials of one account. The design accepts the rest risk: a printed line that names an existing credential, during a refresh of that same file.

The line couples Inflexa to a log line of the proxy. The pin holds the text, and the URL scan of the login already reads the output. If a later version changes the text, each login fails with the tail of its output, and the real-account test of the bump finds it.

## Risks / Trade-offs

- [A later version changes the text of the saved line] → Each login fails loudly with the output tail, and the real-account test of the bump finds it.
- [A v8 release changes the v0 shape again] → The pin holds v8.1.18. A bump must verify the calibration points again (the procedure at the pin site).

## Migration Plan

An existing install pulls the new image at the next `inflexa up`, `inflexa setup`, or server boot, because the gate writes the compose file with the new pin. Compose up then makes the proxy container again on the new image, because its configuration changed. v8 loads the credential files of v7 with no change. A rollback is the previous pin: v7 reads a config file that v8 rewrote, because the only new key is `server.server-id`, and v7 ignores keys it does not know.

# Tasks

## 1. The v8.1.18 pin

- [x] 1.1 Pin `PROXY_IMAGE` to `eceasy/cli-proxy-api:v8.1.18@sha256:070b9b60b93edfb691a80b00335fda5822afd08e99cff5c26bdc36640d745f41`, and name v8.1.18 at the calibration note of the pin site and at the login flag map. Proof: the compose and postgres tests that read the pin pass.
- [x] 1.2 Add a test that reads the client key and keeps the management key of a config file that v8.1.18 rewrote at its start (the hash and the `server.server-id` block). Proof: `proxy_config.test.ts` and `models.test.ts` pass.

## 2. The dead-login verdict of v8

- [x] 2.1 Write the tests of the scenarios of "The credential state of the proxy names a dead login", with the v8 messages. Proof: the v8 messages fail before the change.
- [x] 2.2 Change the dead-login set of `credential_state.ts` to the v8 set (`unauthorized`, `unauthorized (refresh token invalid)`, `invalid grant (retrying)`, `invalid_grant`). Proof: `credential_state.test.ts` passes.

## 3. A login that writes no credential fails

- [x] 3.1 Write the tests of "A login that writes no credential fails": an exit 0 with no saved line, and an exit 0 with a saved line whose file is not in the folder. Proof: they fail before the change, because `loginProvider` gives ok.
- [x] 3.2 Make `loginProvider` give ok only for an exit 0 whose output names a saved credential file that is a regular file with a new stamp. Else it gives an err with the tail of the output, with no control character. Move the tests that wrote no credential to a login that writes one. Proof: `setup.test.ts` and `setup_connection.test.ts` pass.
- [x] 3.3 Add the test of "A login that writes no credential reports a failure" through `signInProvider`, the core of the sign-in route. The route already maps each err to `failed`. Proof: the err has `changed: false`, and `models.connection` does not change.

## 4. Real accounts on v8.1.18

- [x] 4.1 With the user, sign in to Claude on the v7.3.17 pin in the slot stack. Then start the v8.1.18 pin with `inflexa up`. Proof: the container runs v8.1.18, and the v7 credential gives the model list and one chat answer. This manual proof covers the scenario "A new pin replaces a running proxy", because the scenario needs a real engine and two images.
- [x] 4.2 With a real Claude credential, confirm the `count_tokens` 404 `not_found_error` of an inaccessible model. Proof: the proof gives the status and the body.
- [x] 4.3 With the user, sign in to Claude on v8.1.18. The user has no OpenAI account, thus the OpenAI path keeps its automated tests. Proof: the sign-in, the model list, and one chat answer.

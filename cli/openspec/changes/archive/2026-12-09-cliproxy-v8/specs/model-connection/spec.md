## MODIFIED Requirements

### Requirement: A client signs in to a provider through the server

`POST /api/v1/setup/connection/sign-in` with `{ provider: "claude" | "openai" }` MUST start the CLIProxyAPI login of that provider. The SSE answer MUST give `authorize` with the authorization URL and the callback URL first, then `signed_in` or `failed`. A login that succeeds MUST record the cliproxy connection with the provider of the account, and start a boot attempt, or, in `ready`, a restart when the saved `models` block changed or an earlier change did not reach the runtime. The `signed_in` frame MUST say if a restart runs. One connection change MUST run at a time.

#### Scenario: A sign-in gives the URL, then the outcome

- **WHEN** a client starts the sign-in for `claude`, and the person completes the login in a browser
- **THEN** the stream gives `authorize` with the URL and the loopback callback URL, then `signed_in` with `restarting`, and `models.connection` is `{ mode: "cliproxy", provider: "anthropic" }`

#### Scenario: A sign-in keeps the fields of a cliproxy connection

- **GIVEN** a cliproxy connection with `requestTimeoutMs`
- **WHEN** a provider sign-in succeeds
- **THEN** `models.connection` keeps `requestTimeoutMs`, because each cliproxy connection reaches the same local proxy

#### Scenario: A sign-in finishes the connection step

- **GIVEN** a server in `setup_required` with `connection` missing
- **WHEN** the sign-in stream gives `signed_in`
- **THEN** the server starts a boot attempt, and the gate finds the provider credential

#### Scenario: A sign-in during a boot is refused

- **WHEN** a client starts a sign-in while the phase is `starting` or the server stops
- **THEN** the server answers 409 `conflict` as a JSON body and starts no login

#### Scenario: A sign-in from a direct connection drops the direct model pins

- **GIVEN** a direct connection that pins each agent to its model
- **WHEN** a provider sign-in succeeds
- **THEN** `models.agents` holds no pin, and the boot elects the default model of the proxy

#### Scenario: A second change waits for no one

- **WHEN** a client starts a sign-in or writes a direct connection while a sign-in runs
- **THEN** the server answers 409 `conflict` as a JSON body and changes nothing

#### Scenario: A login that the proxy restart fails

- **GIVEN** a running proxy container
- **WHEN** the login succeeds and the restart of the proxy fails
- **THEN** the stream gives `failed` with the reason of the restart, the connection stays recorded, and the server starts no boot attempt

#### Scenario: A client that goes away stops the login

- **WHEN** the client closes the stream before the login ends
- **THEN** the server stops the login container, and a new sign-in can start

#### Scenario: A failed login reports its reason

- **WHEN** the login container exits with a code that is not 0
- **THEN** the stream gives `failed` with the reason and the tail of the output of the container, and the connection does not change

#### Scenario: A login that writes no credential reports a failure

- **WHEN** the login container exits 0, and its output names no saved credential file in the credential folder
- **THEN** the stream gives `failed` with the tail of the output of the container, and the connection does not change

#### Scenario: No container engine refuses before the stream

- **WHEN** a client starts a sign-in and no container engine is ready
- **THEN** the server answers 503 `unavailable` as a JSON body with the reason of the engine

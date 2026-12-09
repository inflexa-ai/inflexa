## MODIFIED Requirements

### Requirement: Postgres is provisioned via Docker Compose alongside the proxy

The CLI SHALL manage CLIProxyAPI (in cliproxy mode), Postgres, and SearXNG as services in a single Docker Compose file, generated into the CLI's data dir. The services SHALL share a network so inter-container communication uses service names rather than host port mapping. The Postgres service SHALL publish the configured port to `localhost` and SHALL persist its data directory under the CLI's data dir via a bind mount at `/var/lib/postgresql` (the PG 18+ parent mount). The SearXNG service SHALL be defined in every connection mode, per the SearXNG requirements of `searxng-provisioning`.

Every service image SHALL be pinned by version tag AND manifest digest (`<name>:<tag>@sha256:<digest>`), and NONE is user-overridable: the proxy as `eceasy/cli-proxy-api:v8.1.18@sha256:070b9b60b93edfb691a80b00335fda5822afd08e99cff5c26bdc36640d745f41`, Postgres as `pgvector/pgvector:0.8.5-pg18@sha256:12a379b47ad65289572ea0756efc11b7c241a6662833e8af7038cd3b73d647e0`, and SearXNG per its own requirement. A floating tag (`latest`, a bare major like `pg18`) SHALL NOT appear in the generated compose file: the launch gate's credential classifications are calibrated against verified proxy behavior, and an upstream push must never change that behavior under an unchanged install — the digest additionally makes a republished tag inert. Bumping a pin is a deliberate code change whose procedure (update tag+digest together, re-verify the launch-gate calibration points) is documented at the pin site.

#### Scenario: First-time provisioning creates the compose file and starts both services

- **WHEN** `inflexa setup` runs and no compose file exists
- **THEN** the CLI generates a `docker-compose.yml` in the data dir defining the mode's services — Postgres and SearXNG always, the proxy in cliproxy mode — on a shared network
- **AND** runs `{runtime} compose up -d` to start the services
- **AND** the Postgres container reports ready via `pg_isready`

#### Scenario: Existing running containers are reused

- **WHEN** `inflexa setup` runs and the containers are already running
- **THEN** the CLI does NOT recreate them and reports them already ready

#### Scenario: Stopped containers are started via compose

- **WHEN** `inflexa setup` runs and containers exist but are stopped
- **THEN** the CLI runs `compose up -d` which starts the existing containers without discarding data

#### Scenario: Provisioning uses the active runtime's compose subcommand

- **WHEN** the active runtime is `podman` and a compose command is issued
- **THEN** the command runs via `podman compose` (not `docker compose`)

#### Scenario: Pre-existing standalone containers are migrated

- **WHEN** containers with the same names exist but were created by individual `docker run` (not compose)
- **THEN** the CLI removes them before running `compose up -d` so compose can recreate them

#### Scenario: A new pin replaces a running proxy

- **GIVEN** a running proxy container of an earlier pin, and its credential files
- **WHEN** the gate runs with a new pin
- **THEN** compose makes the proxy container again on the new image, and the new proxy loads the credential files

#### Scenario: Neither image floats

- **WHEN** the compose file is generated in any mode or channel
- **THEN** every service image reference carries an explicit version tag and a manifest digest, and none is `latest` nor a bare major-version tag

### Requirement: Auth URL is extracted and copied to clipboard

During provider authentication, the CLI SHALL capture the auth container's stdout/stderr (running without `-t` since `--no-browser` needs no PTY), extract the OAuth URL, copy it to the system clipboard, and print it as a plain unwrapped line (not inside a bordered box) so it is easily selectable. The OAuth URL MUST be the authorization request of the provider: its https endpoint, exactly one client id, and exactly one redirect to its callback port. A caller of the callback port can print a different URL into the output.

When `SSH_CONNECTION` is set and the provider has a callback port, the CLI SHALL show the `ssh -L` command for the callback port in a note box before the URL. The command SHALL name the user of the session and the address from `SSH_CONNECTION`. The CLI SHALL NOT show the tunnel command of the container, because that command names `root` and the address of the container.

The login container runs with `--no-browser`, thus the provider login never launches a browser, whatever the browser setting (`INFLEXA_BROWSER`, or the config key `browser`) says.

When the provider has a callback port and stdin is a terminal, the CLI SHALL accept a pasted callback URL while it waits. The person copies the URL from the address bar of the browser after the redirect fails. The CLI SHALL send the same `GET` request to `127.0.0.1:<callback port>` of this machine, where the container publishes the port. The container gets no stdin, so that only the CLI reads the terminal.

When the container exits with a code that is not 0, the CLI SHALL print the tail of the container output. When the output says that the callback port is in use, the message SHALL name the port.

The proxy exits 0 also when its login fails. Thus a login MUST count as a success only when the container exits 0, its output names the credential file that it saved, and that file is a `*.json` regular file in the credential folder that is new or that a save replaced during the login. Each other exit 0 is a failed login: the CLI SHALL print the tail of the container output. The tail MUST hold no control character, no format character, and no line separator, because each local process can reach the callback port and put bytes into the output.

#### Scenario: Auth URL is captured and copied

- **WHEN** the auth container prints an OAuth URL
- **THEN** the URL is extracted, copied to clipboard, and printed as a plain indented line

#### Scenario: A printed URL of a different host is not shown

- **WHEN** the output of the auth container has a URL of a different host, client, or redirect before the OAuth URL
- **THEN** the CLI shows and copies the OAuth URL only

#### Scenario: SSH tunnel command is shown for a session through SSH

- **GIVEN** `SSH_CONNECTION` is set
- **WHEN** the auth container prints an OAuth URL for a provider with a callback port
- **THEN** the `ssh -L` command for the callback port is shown in a note box before the auth URL

#### Scenario: A pasted callback URL completes the sign-in

- **GIVEN** the browser of the person cannot reach the callback port
- **WHEN** the person pastes the URL from the address bar into the terminal
- **THEN** the CLI sends the request to the callback port of this machine, and the login container completes the sign-in

#### Scenario: A printed saved line does not make a success

- **GIVEN** a credential file of an earlier login in the credential folder
- **WHEN** the login container exits 0, and its output names that file, but the login did not save it again
- **THEN** the login fails, and the CLI records no connection

#### Scenario: The callback port is in use

- **WHEN** the engine cannot publish the callback port, because a different process holds it
- **THEN** the CLI prints the exit code, names the port, and prints the output of the engine

#### Scenario: A login that writes no credential fails

- **WHEN** the login container exits 0, and its output names no saved credential file in the credential folder
- **THEN** the login fails with the tail of the container output, and the CLI records no connection

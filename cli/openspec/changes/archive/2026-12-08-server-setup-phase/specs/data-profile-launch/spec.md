# Spec Delta

## MODIFIED Requirements

### Requirement: Missing prerequisites yield actionable errors

The command MUST fail with an error that names the missing prerequisite and its remedy, each time a prerequisite is unavailable. A raw connection error MUST NOT be the form that the user sees. The checks of the prerequisites MUST run before the staging and the trigger.

The server checks the prerequisites of a sandbox before each profile drive, per `local-server`:

- no catalog transfer that merges into the store, and no live transfer of a part that is not complete
- a sandbox image in the engine
- a package store that is present and complete
- no recorded failure of the farm composition of the analysis

The remedies are `inflexa sandbox pull` or the build of a custom image, and `inflexa store download`. A refusal gives 409 `conflict` with the line of the gate, and the command prints it. An analysis with no inputs needs none of them. The command itself does no check of the machine.

The prerequisites of the runtime are the prerequisites of the boot of the local server:

- Postgres that is not provisioned or does not run. A stack that is not provisioned is the setup step `postgres`. The remedy is the setup flow.
- A local proxy that does not answer. The remedy is to start or configure the proxy.
- A provider login that is absent or dead. An absent login is the setup step `connection`. The remedy is `inflexa up` in a terminal.
- An embedder that does not resolve or fails its boot probe. An embedder that does not resolve is the setup step `embedding`. The remedy is `inflexa setup --embeddings`, or the top-level `embedding` config key.

In api-key mode the embedder connects directly to an OpenAI-compatible endpoint, apart from the chat proxy. The vector index of the profile cannot run without an embedder, and it would fail after the sandbox run spent its work. A missing setup step gives the phase `setup_required`, whose unavailable answer names the missing steps. Each other fault gives a boot error of the server, which MUST name the prerequisite and its remedy. The server status, the TUI, and the server log show it. While the runtime is not ready, the command MUST refuse with the unavailable answer of the server, before any staging or trigger.

#### Scenario: Unprovisioned Postgres

- **WHEN** the profile command runs before setup has provisioned Postgres
- **THEN** the local server is in the phase `setup_required` with `postgres` missing, and its unavailable answer names the step
- **AND** the command refuses with the unavailable answer of the server, and nothing is staged

#### Scenario: Missing sandbox image

- **WHEN** the container engine has no sandbox-base image and the analysis has inputs
- **THEN** the server refuses the profile with 409 `conflict`, and the command prints the line that names the image and how to get it
- **AND** nothing is staged

#### Scenario: Unconfigured or broken embedder blocks before any work

- **WHEN** the local server boots with `embedding.mode = "off"`, an incomplete embedding config, or an embedder that fails its probe embedding
- **THEN** for `off` or an incomplete config, the local server is in the phase `setup_required` with `embedding` missing, and its unavailable answer names the step
- **AND** for an embedder that fails its probe embedding, the boot error names the `embedding` config key and the remedial setup command
- **AND** the profile command refuses before staging or triggering anything

## MODIFIED Requirements

### Requirement: The boot hands the SearXNG URL to the harness

The CLI SHALL derive the SearXNG base URL from the channel port and SHALL build the harness's web-search engine over it at the composition root, injecting the engine into the conversation assembly so the conversation agent roster holds `web_search`. The URL is a stack constant the CLI owns: there SHALL be no config field and no variable for the URL itself, the same rule as the proxy endpoint. The port in the URL is the channel port, or `INFLEXA_SEARXNG_PORT` in a dev build.

#### Scenario: The conversation deps carry the URL

- **WHEN** the harness runtime boots the conversation assembly
- **THEN** the conversation deps hold a web-search engine built over `http://127.0.0.1:<channel port>`

### Requirement: SearXNG runs as a compose service of the stack

The CLI SHALL define a SearXNG service in the generated compose file for every connection mode, on the shared stack network. The service SHALL publish its container port 8080 on `127.0.0.1` only, at the channel port (28437 in production, 28438 in development, or `INFLEXA_SEARXNG_PORT` in a dev build). The image SHALL be pinned by dated tag AND manifest digest, the same pin form as the proxy image (a bump changes the tag and the digest together), and SHALL NOT be user-overridable. The service SHALL mount the provisioned settings file read-only at `/etc/searxng/settings.yml`. The service SHALL join the pull list of every compose-pull path in both connection modes.

#### Scenario: The service is in the compose file in every mode

- **WHEN** the compose file is generated in cliproxy mode or in direct mode
- **THEN** the file defines the SearXNG service on the shared network, with the settings-file mount and a loopback-only published port

#### Scenario: The published port answers on loopback

- **WHEN** the stack runs and `GET http://127.0.0.1:<port>/search?q=test&format=json` is issued
- **THEN** the request answers HTTP 200 with a JSON body

#### Scenario: The image is pinned

- **WHEN** the compose file is generated in any mode or channel
- **THEN** the SearXNG image reference carries a dated version tag and a manifest digest

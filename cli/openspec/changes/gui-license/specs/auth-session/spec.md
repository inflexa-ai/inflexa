## MODIFIED Requirements

### Requirement: Device authorization initiation

The session layer SHALL request a device code via `POST https://{INFLEXA_AUTH0_DOMAIN}/oauth/device/code` (form-encoded) with `client_id`, `audience`, and scope `openid profile email offline_access read:license`. The `read:license` scope lets the token of the CLI read the license of the user at Nexus.

#### Scenario: Successful initiation

- **WHEN** the request succeeds
- **THEN** the parsed response provides `device_code`, `user_code`, `verification_uri_complete`, `expires_in`, and `interval` for the polling phase

#### Scenario: Initiation rejected

- **WHEN** Auth0 responds with a non-200 status (e.g. device grant not enabled on the application)
- **THEN** a typed error is returned carrying Auth0's `error_description` verbatim

#### Scenario: The scope names the license

- **WHEN** the session layer requests a device code
- **THEN** the `scope` field holds `read:license`

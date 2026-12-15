## MODIFIED Requirements

### Requirement: Login command

`inflexa auth login` SHALL run the device authorization flow: print the verification URL (`verification_uri_complete`) and user code, best-effort open the URL in the default browser through the shared helper of `artifact-open` (failures ignored silently), poll until completion, persist the tokens, and print a success message with the access token expiry. The printed URL and code SHALL always be shown regardless of whether the browser opened.

#### Scenario: Successful login

- **WHEN** the user runs `inflexa auth login` and approves in the browser
- **THEN** the CLI prints the URL and code, waits, then prints success with the token expiry, and `auth.json` contains access, refresh, and ID tokens

#### Scenario: Missing configuration

- **WHEN** the user runs `inflexa auth login` with any `INFLEXA_AUTH0_*` variable unset
- **THEN** the CLI prints an error naming each missing variable and exits non-zero without any network request

#### Scenario: Authorization denied

- **WHEN** the user clicks "Deny" in the browser
- **THEN** the CLI prints that authorization was denied and exits non-zero, leaving no tokens stored

#### Scenario: Device code expires

- **WHEN** the user never completes the browser step within the code's lifetime
- **THEN** the CLI prints that the code expired and to run `inflexa auth login` again, and exits non-zero

#### Scenario: Re-login while authenticated

- **WHEN** the user runs `inflexa auth login` while already logged in
- **THEN** the flow runs normally and the stored tokens are replaced by the new ones

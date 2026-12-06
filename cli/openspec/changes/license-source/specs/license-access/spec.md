## MODIFIED Requirements

### Requirement: The server asks Nexus for the license of the credential

With an access token, the server MUST call `GET {nexus}/api/v1/me/license` with `Authorization: Bearer <token>`. With a key, it MUST call `GET {nexus}/api/v1/license-key` with `X-Inflexa-License-Key`. The answer is `licensed`, `unlicensed`, `refused`, or `no answer`. A 200 with `licensed: true` or `false` gives the first two. A 401 gives `refused`. A 403 for a token on the license route also gives `refused`, because a token without `read:license` gets it. Each other status, a network failure, a timeout, or a body whose `licensed` does not parse gives `no answer`. The display fields of a licensed answer do not decide the answer. A license call MUST follow no redirect: a redirect gives `no answer`, and no request goes to its location.

#### Scenario: A licensed user

- **WHEN** Nexus answers 200 with `{"licensed": true}`
- **THEN** the answer is `licensed`, and the server writes the time of the answer to `<data>/license.json`

#### Scenario: A user with no seat

- **WHEN** Nexus answers 200 with `{"licensed": false}`
- **THEN** the answer is `unlicensed`, and the server removes the time of the last licensed answer

#### Scenario: A sign-in from before the scope

- **GIVEN** a stored sign-in whose token has no `read:license`
- **WHEN** Nexus answers 403 on `GET /api/v1/me/license`
- **THEN** the answer is `refused`, the server removes the time of the last licensed answer, and the activation page asks for a new sign-in

#### Scenario: A redirect

- **WHEN** Nexus answers a license call with a redirect
- **THEN** the answer is `no answer`, and the server sends no request to the new location

#### Scenario: Nexus does not answer

- **WHEN** the request fails, or Nexus answers 503
- **THEN** the answer is `no answer`, and the server keeps the time of the last licensed answer

## ADDED Requirements

### Requirement: A licensed answer carries the source of the license

A licensed answer MUST carry the source of the license when Nexus sends its display fields. For a token, the source is `{kind: "user", organizations}` from the `organizations` list of `GET /api/v1/me/license`, each with `id` and `name`. For a key, the source is `{kind: "key", nickname, organization}` from `key.nickname` and `organization` of `GET /api/v1/license-key`. An answer with no display fields, with display fields that do not parse, or with an empty `organizations` list, MUST stay `licensed` with no source.

#### Scenario: A signed-in user with organizations

- **WHEN** Nexus answers 200 with `{"licensed": true, "organizations": [{"id": "<uuid>", "name": "Acme"}]}`
- **THEN** the answer is `licensed` with the source `{kind: "user", organizations: [{id: "<uuid>", name: "Acme"}]}`

#### Scenario: A license key with a nickname

- **WHEN** Nexus answers 200 with `{"licensed": true, "key": {"nickname": "Lab PC 1"}, "organization": {"id": "<uuid>", "name": "Acme"}}`
- **THEN** the answer is `licensed` with the source `{kind: "key", nickname: "Lab PC 1", organization: {id: "<uuid>", name: "Acme"}}`

#### Scenario: An older Nexus

- **WHEN** Nexus answers 200 with `{"licensed": true}`
- **THEN** the answer is `licensed` with no source

#### Scenario: A display field that does not parse

- **WHEN** Nexus answers 200 with `{"licensed": true, "organizations": "Acme"}`
- **THEN** the answer is `licensed` with no source

#### Scenario: An empty list of organizations

- **WHEN** Nexus answers 200 with `{"licensed": true, "organizations": []}`
- **THEN** the answer is `licensed` with no source

### Requirement: The daily question refreshes the source

When the daily question gets a licensed answer while the server serves the bundle, the state `ready` MUST take the source of that answer.

#### Scenario: A renamed organization

- **GIVEN** a server in the state `ready` with the organization `Acme`, and a browser session
- **WHEN** the daily question gets a licensed answer with the organization `Acme Labs`
- **THEN** the state `ready` carries the organization `Acme Labs`

#### Scenario: A daily answer with no display fields

- **GIVEN** a server in the state `ready` with a source, and a browser session
- **WHEN** the daily question gets `{"licensed": true}`
- **THEN** the state `ready` has no source

#### Scenario: A daily question with no answer

- **GIVEN** a server in the state `ready` with a source, a browser session, and a licensed answer 2 days ago
- **WHEN** the daily question gets no answer
- **THEN** the state `ready` keeps its source

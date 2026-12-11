## MODIFIED Requirements

### Requirement: A report thread in the list carries the state of its page

Each thread of `GET {A}/threads` MUST carry `reportPage`. It MUST be `null` for a thread that is not a report. For a report thread it MUST be `{ state: "none" }`, `{ state: "draft", rendered }`, or `{ state: "recorded", versionId, recordedAt }`, with `recordedAt` in ISO 8601. `rendered` is a boolean: it is true when a preview of the session wrote a page and stamped the render, also when the draft changed after that. It is the marker of the stamp, not a check of the disk. The route MUST read the states in the read of the page, thus a list of reports costs one request. The other thread routes MUST NOT carry the key.

#### Scenario: The reports of an analysis with their states

- **GIVEN** an analysis with a report with no page, a report with a draft that no preview rendered, a report with a draft that a preview rendered, and a report with a recorded version `v-1`
- **WHEN** a client sends `GET {A}/threads?type=report`
- **THEN** the items carry the states `none`, `draft` with `rendered` false, `draft` with `rendered` true, and `recorded`, and the recorded item carries `versionId` `v-1` and its `recordedAt`

#### Scenario: A conversation in the list

- **WHEN** a client lists the threads of an analysis that holds a conversation
- **THEN** the item of the conversation carries `reportPage` `null`

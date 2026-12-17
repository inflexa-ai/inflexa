# tui-harness-chat delta

## ADDED Requirements

### Requirement: One canonical conversation thread binds per analysis

At the `ready` edge of server boot and on analysis switches, the TUI MUST resolve the open analysis's single canonical conversation via `GET /api/v1/analyses/:analysisId/conversation` (`fetchConversation`). The TUI MUST NOT mint client-side UUIDv7 thread ids. On lookup failure, it MUST notify and leave `sessionId` unbound.

#### Scenario: Ready edge binds canonical conversation from server

- **GIVEN** a booted server whose `GET /api/v1/analyses/a1/conversation` returns thread `t-canonical`
- **WHEN** the TUI opens analysis `a1`
- **THEN** `workspace.sessionId` binds to `t-canonical` without generating a client UUID

#### Scenario: Failed conversation lookup does not mint a local thread id

- **GIVEN** a server returning an error from `GET /api/v1/analyses/a1/conversation`
- **WHEN** `resolveThreadId` runs
- **THEN** it notifies the user and returns `null`

## REMOVED Requirements

### Requirement: The thread binds one-to-one to the session through the local server

**Reason**: Replaced by "One canonical conversation thread binds per analysis" with multi-session thread management removed.

# local-server delta

## ADDED Requirements

### Requirement: Canonical conversation route per analysis

`GET /api/v1/analyses/:analysisId/conversation` MUST resolve the canonical live `conversation` thread of the analysis for `"local"` via `ThreadStore.resolveConversationThread(analysisId, "local")`, enrich it with `ThreadActivity`, and return `ThreadSummary`. Before the runtime reaches `ready`, it MUST answer `503 unavailable`.

#### Scenario: Canonical conversation resolves idempotently

- **GIVEN** an analysis with a booted runtime
- **WHEN** a client requests `GET /api/v1/analyses/a1/conversation` twice
- **THEN** both requests return `200` with the same `ThreadSummary` id and live activity

### Requirement: Thread routes refuse unknown thread ids and omit multi-session mutations

`POST {T}/chat`, `GET {T}/stream`, `GET {T}/agents`, `DELETE {T}/inbox/:messageId`, and `GET {T}/background` MUST return `404 not_found` when `threadId` does not name a live thread of `analysisId`. Multi-session mutation routes (`PATCH {T}`, `DELETE {T}`, `POST {T}/restore`, `POST {T}/purge`) MUST NOT be mounted. `API_VERSION` MUST be 12.

#### Scenario: Unknown thread id is refused on chat and stream

- **GIVEN** an analysis with a booted runtime and an uncreated UUID `t-new`
- **WHEN** a client sends `POST /api/v1/analyses/a1/threads/t-new/chat` or `GET /api/v1/analyses/a1/threads/t-new/stream`
- **THEN** the server answers `404 not_found` and creates no thread row

#### Scenario: Removed thread mutation routes return 404

- **WHEN** a client sends `PATCH`, `DELETE`, `POST .../restore`, or `POST .../purge` on `/api/v1/analyses/a1/threads/t1`
- **THEN** the server answers `404 not_found`

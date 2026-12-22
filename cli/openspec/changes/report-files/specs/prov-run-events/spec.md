## MODIFIED Requirements

### Requirement: Report provenance events exist in the bus contract

The `BusEvent` union MUST carry the report provenance family, each member scoped by `analysisId` and stamped with a `ProvActor`. Each member also carries `model: ProvModelId`, the model that drives the session at emit time:

- `prov.session_created` — carries `session: { threadId, kind: "conversation" | "report", parentThreadId? }`. One member records both session kinds, because to start a session is one domain action and the kind is its data.
- `prov.report_block_added`, `prov.report_block_changed`, `prov.report_block_removed`, `prov.report_block_moved` — each carries `threadId`, `blockId`, and `blockKind`.
- `prov.report_title_set` — carries `threadId` and `title`.
- `prov.report_derivation_run` — carries `threadId`, `outputPath`, `outputHash`, `scriptHash`, and `sources` as `(path, hash)` pairs.
- `prov.report_previewed` — carries `threadId` and `documentHash`.
- `prov.report_version_recorded` — carries `threadId`, `versionId`, and `replaced`.

The payload ref types MUST come from `@inflexa-ai/prov-kernel`, re-exported through `src/types/prov.ts` like the core refs, because the kernel owns the dialect shapes. The events live in `src/types/events.ts`. The bus telemetry projection MUST surface identifying fields for each member: the thread id, plus the block id and its kind, the version id, or the output path where the member carries one. The payload MUST NOT carry API keys, credentialed URLs, or prompt content.

#### Scenario: A report session creation crosses the bus

- **WHEN** the harness reports a created report session with its parent thread
- **THEN** the bus receives one `prov.session_created` whose session carries the thread id, the kind `report`, and the parent thread id

#### Scenario: A block act crosses the bus

- **WHEN** the harness reports a changed chart block
- **THEN** the bus receives one `prov.report_block_changed` with the thread id, the block id, and the kind `chart`

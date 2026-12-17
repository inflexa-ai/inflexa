## MODIFIED Requirements

### Requirement: Callers publish via Bus.emit

Callers SHALL publish events using `Bus.emit("inflexa", event)` where `event` conforms to
`BusEvent`.

#### Scenario: Publishing a provenance event

- **WHEN** a caller invokes `Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: "a1", ... })`
- **THEN** the event is delivered to all listeners registered on the `"inflexa"` channel
- **AND** the event is stamped with `__infId` by the emit override

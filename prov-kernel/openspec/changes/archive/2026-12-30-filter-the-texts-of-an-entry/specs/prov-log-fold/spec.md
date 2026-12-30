## MODIFIED Requirements

### Requirement: The delta of one event depends on the event only

`applyProvEventDelta` SHALL give the delta of one event as a JSON object. It SHALL depend on the options of the model, the event, the filter of the host, and the names of the analysis that the caller gives, and on no earlier event. A `report_version_recorded` with `replaced` true SHALL give no generation, no attribution, and no specialization of the version, because an earlier entry holds them. An event that the kernel cannot apply SHALL give an error value.

#### Scenario: Two recorders write one event

- **WHEN** two recorders with different earlier events make the delta of one event
- **THEN** the two deltas have one canonical text

#### Scenario: An event with no analysis before it

- **WHEN** the first event of a log is the start of a run
- **THEN** its delta declares the analysis entity

#### Scenario: A version is recorded and then replaced

- **WHEN** the entries hold a `report_version_recorded` with `replaced` false and one with `replaced` true for one version
- **THEN** the document has one generation, one attribution, and one specialization of the version, and it has the two acts

#### Scenario: An event lacks its step

- **WHEN** a `file_written` with the generation `step` has no step
- **THEN** the result is the error `prov_apply_failed`

#### Scenario: A host changes its filter

- **WHEN** one event passes two filters
- **THEN** the two deltas have the same records and the same relations, and they differ only in the texts, `inflexa:leftOut`, and `inflexa:phiFilter`

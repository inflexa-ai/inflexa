## ADDED Requirements

### Requirement: The look at one block
`look_at_block` MUST take the id of a chart or a figure of the draft, and give a picture of it. A chart MUST draw from the option of the view, at the page box, to an SVG that becomes a PNG in the process. A PNG, a JPEG, a GIF, and a WebP figure MUST go as it is, and an SVG figure MUST become a PNG. The tool MUST need no browser and no container. The draw of an SVG MUST run in the worker that decodes untrusted files, under its memory limit and its deadline, because the text of an SVG figure is untrusted. A draft with gaps, and an id that names no chart and no figure, MUST each be a typed outcome. The tool MUST NOT judge the picture.

The look at a chart MUST stamp the hash of its value in the view on the session state. The record MUST hash the same value. A failed picture MUST stamp nothing.

#### Scenario: A look at a chart
- **WHEN** the agent looks at the chart `c1` of a finished draft
- **THEN** the result carries one PNG picture, and the state holds the hash of the value of `c1`

#### Scenario: A look at a paragraph
- **WHEN** the agent looks at a text block
- **THEN** the outcome states that the block has no picture, and no stamp lands

### Requirement: The record needs a look at each chart
The record MUST refuse until the agent looked at each chart in its current form. The record MUST build the view, hash the value of each chart, and compare it with the hash that the last look at that chart stamped. A chart with no stamp or with a different hash MUST refuse the record, and the refusal MUST name each such chart. A change of prose MUST NOT need a new look. The rule MUST read no model judgment.

#### Scenario: A never-seen chart cannot record
- **WHEN** the gate passes and no look ran on the chart `c1`
- **THEN** the record refuses and names `c1`, and the store holds no new row

#### Scenario: A stale look does not count
- **WHEN** the agent looked at `c1`, and then changed its encoding
- **THEN** the record refuses until a new look at `c1`

#### Scenario: A change of prose keeps the looks
- **WHEN** the agent looked at each chart, and then changed a text block
- **THEN** the record passes with no new look

#### Scenario: A report with no chart
- **WHEN** the draft holds no chart
- **THEN** the record needs no look

## MODIFIED Requirements

### Requirement: The gate runs before each record
The record tool MUST run the full validation before `store.record`, on every record — the first and each later one alike. The validation MUST cover the finish, the resolution of every reference, the chart-encoding match, and the assert match. Only a pass MUST reach the store. The record MUST save the view that the gate built, with the document and the snapshot. A later record replaces the one version through the store contract. Thus a version state that the gate did not accept never lands. A failed gate on a later record MUST leave the stored version as it was. The record MUST write the document value that the gate validated. The one-per-thread rule of the store bounds a concurrent race.

#### Scenario: A failed gate records nothing
- **WHEN** one reference of the document fails its assert
- **THEN** the record refuses, and the store holds no new row

#### Scenario: A pass records one version
- **WHEN** the gate passes and the thread holds no version
- **THEN** the store records the version, and the tool gives the version id

#### Scenario: A re-record runs the gate again
- **WHEN** the agent amends a block after a record, previews, looks, and records again
- **THEN** the gate validates the amended document, and the one version carries it on a pass

#### Scenario: A failed re-record keeps the stored version
- **WHEN** a later record fails its gate
- **THEN** the stored version stays as the earlier record left it

## REMOVED Requirements

### Requirement: The eyes seam
**Reason**: No part of a report session opens a browser.
**Migration**: Remove `eyes`, `resolveCompositionEyes`, and the `chrome` config from the composition.

### Requirement: The eyes tool
**Reason**: `look_at_block` gives the picture of a chart or a figure with no browser, and the preview gives the numbers as data.
**Migration**: None for a host. The agent uses `look_at_block`.

### Requirement: The URL seam receives the page path relative to the analysis root
**Reason**: No page is served.
**Migration**: Remove `resolveReportPageUrl` from the composition.

### Requirement: The look-before-record rule
**Reason**: A part of it no longer holds. The requirement "The record needs a look at each chart" takes its place.
**Migration**: Refer to the new requirement.

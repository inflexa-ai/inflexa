# report-verification Specification

## Purpose

Define the gate that stands before a recorded report version, and the eyes of the
builder loop. The gate is the guarantee against fabrication: a claim that binds a
real coordinate and states a wrong number fails here, and no model judgment joins
the rule.

The version store is append-only, thus the gate runs first, and a version that the
gate did not accept never exists. The eyes give the agent a look at the rendered
page, and the look-before-record rule makes the look a mechanical precondition. The
visual judgment itself stays with the agent, and it stays advisory.

## Requirements

### Requirement: A failure names its block
Each gate failure MUST carry the `id` of the block that holds the failed part. Thus the agent repairs one block, and not the report at large.

#### Scenario: The failure carries the block id
- **WHEN** the metric block `m1` fails its assert
- **THEN** the failure names `m1` and the reason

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

### Requirement: The look at one block
`look_at_block` MUST take a list of 1 to 20 ids of charts and figures of the draft, and give one picture of each, in the order of the request, with the id of its block before it. The pictures of one look MUST take at most 10 MB. A block past that size, and an id that names no chart and no figure, MUST each state a reason, and each other block MUST still show. A picture library that does not load is such a reason. An id that the list repeats MUST show one time. A chart MUST draw from the option of the view, at the page box, to an SVG that becomes a PNG in the process. A PNG, a JPEG, a GIF, and a WebP figure MUST go as it is, and an SVG figure MUST become a PNG. The tool MUST need no browser and no container. The draw of an SVG MUST run in the worker that decodes untrusted files, under its memory limit and its deadline, because the text of an SVG figure is untrusted. A draft with gaps MUST be a typed outcome. The tool MUST NOT judge the picture.

The look MUST stamp, for each chart that it shows, the hash of its value in the view on the session state. The record MUST hash the same value. A failed picture MUST stamp nothing, and a failed stamp MUST remove the picture of its block.

#### Scenario: A look at a chart
- **WHEN** the agent looks at the chart `c1` of a finished draft
- **THEN** the result carries one PNG picture, and the state holds the hash of the value of `c1`

#### Scenario: A look at a paragraph
- **WHEN** the agent looks at a text block
- **THEN** the entry of the block states that it has no picture, and no stamp lands

#### Scenario: A look at a group of blocks
- **WHEN** the agent looks at a figure, a paragraph, and two charts in one call
- **THEN** the result carries the pictures of the figure and of the two charts, in that order, with their ids
- **AND** the entry of the paragraph states its reason, and the state holds the hash of each chart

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

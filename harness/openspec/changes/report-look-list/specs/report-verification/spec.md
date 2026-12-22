## MODIFIED Requirements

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

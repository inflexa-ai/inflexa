# report-selection-relay Specification

## Purpose

Lets the host of a framed report page learn what text a person selected in the page, with the kind and the id of the block that holds it. The page sends the selection only to the host origin that the embedder configured.

## Requirements

### Requirement: The selection message contract
A selection message MUST be one plain object with exactly these members: `type` is `"inflexa.report-selection"`, `version` is `1`, `reportId` is the report session that the page renders, `kind` is the kind of the originating block, `blockId` is the id of that block, `text` is the quoted text, and `truncated` tells whether the page cut the text. The harness MUST publish the schema of the message in a module that imports only `zod`, thus a browser host validates with the same schema.

#### Scenario: The exact message of a valid selection
- **WHEN** a person selects `First paragraph.` inside the text block `t1` of a page that the render gave a host origin
- **THEN** the page of the report session `report-1` posts `{ "type": "inflexa.report-selection", "version": 1, "reportId": "report-1", "kind": "text", "blockId": "t1", "text": "First paragraph.", "truncated": false }`
- **AND** the published schema accepts the message

#### Scenario: The schema refuses a message of a different shape
- **WHEN** a host validates an object with an extra member, an unknown kind, a text of white space alone, an id outside printable ASCII, no report id, or a different version
- **THEN** the published schema refuses it

### Requirement: The message names the report session
The render MUST take the id of the report session with the host origin, and each message MUST carry it as `reportId`. One origin serves each report session, and the frame of a host can navigate to a different session. Thus a host accepts a message only when `reportId` is the session that it opened. A report id MUST be 1 to 128 characters of printable ASCII, and the render MUST refuse a different one.

#### Scenario: A message names the session of its page
- **WHEN** the preview of the report thread `t1` renders the page with a host origin
- **THEN** each message of the page carries `reportId: "t1"`

#### Scenario: A report id outside printable ASCII fails the render
- **WHEN** a caller renders a page with the report id `reporté`
- **THEN** the render fails, and it gives no page

### Requirement: The message goes only to the configured host origin
The page MUST post each message to `window.parent` with the configured host origin as the target origin, and never with `"*"`. A configured origin MUST be one `http` or `https` origin with no path, query, fragment, or credentials. Text that is not such an origin MUST be refused before it reaches a render, and the render MUST refuse it again at run time.

#### Scenario: The target origin is the configured origin
- **WHEN** the render gets the host origin `https://app.example.com` and a person selects text in a block
- **THEN** the page posts the message to its parent with the target origin `https://app.example.com`

#### Scenario: A malformed origin is refused
- **WHEN** an embedder parses `*`, `null`, `https://app.example.com/path`, `ftp://app.example.com`, or `https://user@app.example.com`
- **THEN** the parse gives an error, and no origin reaches the render

#### Scenario: An unchecked origin fails the render
- **WHEN** a caller passes `*` to the render as the host origin without the schema
- **THEN** the render fails, and it gives no page

#### Scenario: A page that is not in a frame posts nothing
- **WHEN** the page is the top window and a person selects text
- **THEN** the page posts no message

### Requirement: No configured origin sends no message
When the render gets no host origin, the page MUST hold no selection script, and it MUST be byte-identical to the page of a render that does not know of the selection relay.

#### Scenario: An absent origin gives no script
- **WHEN** the caller renders a document with no host origin and a person selects text in the page
- **THEN** the page posts no message, and its HTML holds no selection script

### Requirement: The originating block
The page MUST find the nearest marked element of the start and of the end of the selected range. When the two carry the same block id, that block MUST be the originating block. Otherwise the originating block MUST be the nearest marked ancestor of the common ancestor of the range.

#### Scenario: Two paragraphs of one text block
- **WHEN** a person selects from the first paragraph to the second paragraph of the text block `t1`
- **THEN** the message names `t1` and the kind `text`

#### Scenario: A range across two blocks of one section
- **WHEN** a person selects from a text block to a claim block, and both are children of the section `s`
- **THEN** the message names `s` and the kind `section`

### Requirement: A selection that names no single block sends nothing
The page MUST post no message when the selection has more than one range, when the range holds no text after a trim of white space, when no block is found, when the block id is longer than 128 UTF-16 code units or holds a character outside printable ASCII (U+0020 to U+007E), or when a second block holds the same id. Such an id reads back from its attribute unchanged, and no other id reads back as one.

#### Scenario: A block id at the bound
- **WHEN** a person selects text in a block whose id is 128 code units long, and in a block whose id is 129 code units long
- **THEN** the page posts a message for the first block and no message for the second
- **AND** the published schema accepts a block id of 128 code units and refuses one of 129

#### Scenario: A block id with markup stays data
- **WHEN** a block id holds `</script><script>`
- **THEN** the page script still runs, and a selection in that block posts its id unchanged

#### Scenario: An id that two blocks share
- **WHEN** a text block and a claim block hold the id `twin`, and a person selects text in the text block
- **THEN** the page posts no message

#### Scenario: A selection of two ranges
- **WHEN** a person selects two ranges in two blocks at one time
- **THEN** the page posts no message

#### Scenario: An id outside printable ASCII
- **WHEN** a person selects text in a block whose id holds a CR, a NUL, U+FEFF, or a letter outside ASCII
- **THEN** the page posts no message
- **AND** a selection in a block of a printable ASCII id on the same page posts its message

#### Scenario: A range outside each block
- **WHEN** a person selects text in the page title or the footer
- **THEN** the page posts no message

### Requirement: The quoted text is bounded
The page MUST trim the white space at the two ends of the selected text, and it MUST cut the text at 2000 UTF-16 code units. A cut MUST NOT split a surrogate pair, and a cut MUST set `truncated` to `true`. The schema MUST refuse a text longer than the bound.

#### Scenario: A long selection is cut
- **WHEN** a person selects 2500 characters of text in one block
- **THEN** the message carries the first 2000 characters and `truncated: true`

#### Scenario: A cut keeps a surrogate pair whole
- **WHEN** the 2000th code unit of a selection is the first half of a surrogate pair
- **THEN** the message carries the first 1999 code units and `truncated: true`

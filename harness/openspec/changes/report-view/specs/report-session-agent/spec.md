## ADDED Requirements

### Requirement: The preview gives the report as the person sees it
The preview tool MUST run the finish first. A gap list MUST return as data. On a pass, the tool MUST resolve each reference and build the report view, and it MUST give for each block with a value the text that a reader sees: the printed metric, the header labels and the first rows of a table in printed form with its row counts, and the type, the axis titles, the series, and the drawn points of a chart. It MUST write no file. An unresolved reference, a resolver absence, a value problem, and a view past its limit MUST each be a typed outcome that names the cause. On a pass, the tool MUST stamp the hash of the draft on the session state.

#### Scenario: The agent reads the printed number
- **WHEN** the preview passes over a metric that binds `0.0000381`
- **THEN** the result holds the text `3.8e-5` for that block

#### Scenario: An unfinished draft returns the gaps
- **WHEN** the agent calls the preview on a draft with an empty section
- **THEN** the result carries the gap list, and no stamp lands

#### Scenario: A view past the limit
- **WHEN** the figures of the draft pass the limit of the view
- **THEN** the outcome names the largest blocks and their sizes

### Requirement: The prompt teaches the look at each chart
The prompt MUST teach this loop: preview, compare each printed number with the prose, look at each chart that is new or changed, repair, and record. The prompt MUST state that the record refuses while a chart has no look at its current form, and that a change of prose needs no look. The prompt MUST name the faults that only a picture shows: clipped or covered text, a raw column name on an axis, an unreadable scale, an empty plot, and a caption that promises what the plot does not show. The prompt MUST state that a person exports the HTML file and the Word file from the report, and prints a PDF, and that no script makes one.

#### Scenario: The prompt teaches the short loop
- **WHEN** a reviewer reads the prompt module
- **THEN** the look at each new or changed chart is present, and no line names a page, a slice, a coverage, a console, or a request

#### Scenario: A person asks for a PDF
- **GIVEN** a finished draft
- **WHEN** the person asks for the report as a PDF
- **THEN** the agent records the version and tells the person to export or print it, and it calls no script tool for a file

### Requirement: The report tools name their calls
The report tools MUST give a call detail that names their subject. `add_block` names the kind, with the title of a section or the file name of a bound artifact. `change_block`, `move_block`, and `remove_block` name the block id. On an ok outcome, `preview_report` names the count of its blocks. `record_report_version` names the version on a creation, and it names the replacement on a later record. `look_at_block` names the block and the look outcome, and the listing tool names the listed count with the truncation.

#### Scenario: An added section names its title
- **WHEN** the agent adds a section block titled "Summary"
- **THEN** the call line reads the kind and the title

#### Scenario: An added table names its file
- **WHEN** the agent adds a table block bound to a workspace path
- **THEN** the call line reads the kind and the file name of the path

#### Scenario: A re-record names the replacement
- **WHEN** the agent records on a thread that holds a version
- **THEN** the call line names the update, and it does not read as a refusal

## MODIFIED Requirements

### Requirement: The value bridge
A pure module beside the renderer MUST map resolved values onto `RenderValues`: a scalar to a metric value, rows to a table, and a file echo to a figure source through a caller-supplied policy. The view build gives a policy that returns the data URL of the pinned bytes. The bridge MUST NOT read a file and MUST NOT resolve a reference itself.

#### Scenario: A file echo becomes a figure source
- **WHEN** the bridge maps a resolved file echo with a policy that builds a source string
- **THEN** the figure entry carries the policy result as its `src`

#### Scenario: A value type mismatch is a bridge refusal
- **WHEN** a table block's reference resolves to a scalar
- **THEN** the bridge returns typed data that names the block and the mismatch

### Requirement: The preview announces a rendered page as one durable chat part

When the preview passes and the stamp lands, `preview_report` SHALL emit one `data-report-rendered` part through the emit sink of its tool context. The part SHALL carry an `id` unique to the emission, the `renderedAt` ISO timestamp of the render, and the `title` of the rendered document. A record of a draft that no preview showed SHALL emit the same part, and a record of the draft that the last preview showed SHALL emit none. The tool SHALL NOT emit the part on any degraded arm, because a degraded arm shows no fresh report.

The part SHALL be a durable conversation part in the part registry, thus the display projection of the turn persists it in the position of its emission. A reload then shows the entry where the render ran.

The part is a placement record and a freshness signal only. The part SHALL carry no page path, no format field, no version internals, and no minted URL. The version store and the view read of the runtime SHALL stay the authority for what is viewable.

#### Scenario: A rendered page emits one part

- **WHEN** the agent calls `preview_report` and the preview passes
- **THEN** the tool emits exactly one `data-report-rendered` part, with a per-emission id, the ISO timestamp of the render, and the title of the document

#### Scenario: A degraded arm emits nothing

- **WHEN** the tool returns any arm other than `rendered`
- **THEN** the tool emits no part

#### Scenario: The part persists into the display projection

- **GIVEN** a turn whose loop records the conversation display
- **WHEN** the tool emits the part between two text runs
- **THEN** the persisted display of the turn holds the part between the two text runs

## REMOVED Requirements

### Requirement: The URL space of a session page
**Reason**: No page is served.
**Migration**: Serve the view and the exports from a route of the host. `buildReportSessionUrl` and `reportSessionResourceId` go.

### Requirement: The session-page publisher seam
**Reason**: No page is served.
**Migration**: Remove `makeSessionPagePublisher` from the composition.

### Requirement: The render-and-preview tool stages the closure of the page
**Reason**: The preview gives the view as data and writes no file.
**Migration**: Read the view through `CoreRuntime.reports`.

### Requirement: The prompt limits the looks and the finish calls
**Reason**: The loop has no page look. The requirement on the look at each chart takes its place.
**Migration**: None.

### Requirement: The session tools name their calls
**Reason**: A part of it no longer holds. The requirement "The report tools name their calls" takes its place.
**Migration**: Refer to the new requirement.

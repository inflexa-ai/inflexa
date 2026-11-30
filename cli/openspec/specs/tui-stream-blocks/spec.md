# tui-stream-blocks Specification

## Purpose
The blocks that render the parts of the chat stream in the TUI. `MessageBlock` maps each part kind onto a block, and the switch fails the build for a part kind with no renderer. Each block is a themed widget with primitive props in `src/tui/components/`, and the design gallery shows each block state.

## Requirements

### Requirement: Eight canonical stream-block states

The chat stream SHALL render the eight canonical block states of the design system, each as a gutter-marked block sharing the fixed 2-cell gutter (`size.gutter`) so only the marker glyph and its role color change between blocks:

1. **welcome / startup** — shown at the top of an empty stream; a wordmark plus the active context (greeting, anchor path with ✓/⚠ badge, resume hint, command hint).
2. **plain chat turn** — the existing user/assistant `MessageBlock` (markdown body under a `>`/`<` marker).
3. **thinking / reasoning** — a `◆ thinking` marker, an optional duration, and a collapsed-by-default italic reasoning body that can expand.
4. **tool call & result** — a `▸` marker with the tool/verb name and the call's detail, and the call's status (ok / running / error / denied / background, with duration); a call that a message moved to the background reads `runs in the background` until its background call ends, then the end state of the call, with `see turn N` when the transcript shows the turn that took the end; the detail sits on the name line when it fits and reflows to one indented row beneath when it does not (see "A tool block reflows a detail that does not fit"); for a call without a rendered result the status sits on the name line (see "Tool status placement is prop-controlled"), and for a call with a result the result renders in a `<code>` block with the status as a completion line beneath it.
5. **long-running run / task** — a `●` marker with the run name, a progress bar, and an indented step list (done / running / queued).
6. **diff / file edit** — a `✎` marker with the file name and +/− counts, the hunk rendered via the `<diff>` renderable, and accept/reject/edit affordances.
7. **error / abort** — a `✗` marker, the abort/error summary, and a bordered callout (using `stroke.danger` chrome and `onAccent` foreground on any filled region); the degraded-anchor case (`markerWritten = false`) renders its callout from existing anchor state.
8. **command palette** — the existing `^K` palette overlay.

Each block SHALL map to a single built-in opentui renderable (no custom drawing), read all colors via `theme().<role>`, all non-ASCII glyphs via `GLYPHS`, and all spacing/dimension/stroke via the design tokens. Markers SHALL come from the shared marker set (`MARKERS`) in `src/lib/design_system.ts`.

A call in the background that runs MUST show the live parts of its call as its activity line: the progress of the call, or what its sub-agent does.

#### Scenario: A call in the background shows its state

- **GIVEN** a tool call that a message moved to the background
- **WHEN** its background call runs, and later ends in turn 4
- **THEN** the block reads `runs in the background`, then `ended, see turn 4`

#### Scenario: Blocks share the fixed gutter

- **WHEN** any two block types render consecutively in the stream
- **THEN** their content aligns in the same gutter column (`size.gutter`) and only the marker glyph and its color differ

#### Scenario: Each block uses a built-in renderable

- **WHEN** a block renders code, a diff, a wordmark, or text
- **THEN** it uses `<code>`, `<diff>`, `<ascii_font>`, or `<text>`/`<box>` respectively — no custom cell drawing

#### Scenario: No inlined hex or glyph literals

- **WHEN** a block paints a color or prints a non-ASCII glyph
- **THEN** the color comes from `theme()` and the glyph from `GLYPHS`, never an inline literal

### Requirement: Tool status placement is prop-controlled

`ToolBlock` SHALL take an `inlineStatus?: boolean` prop controlling where the call's status (glyph + label + optional duration) renders: on the name line — after the name and, when it fits there, the detail, separated by a `space.md` gap — or as a standalone completion line below the block's content. The default SHALL derive from the result: a block without a `result` renders on the name line (live harness tool events never carry a result, so every live call uses that form), and a block with a `result` keeps the completion line below the `<code>` panel, where an inline status would strand the outcome above the output it describes. An explicit prop value SHALL override the derivation (the design gallery pins both forms).

When the detail reflows to a continuation row, the status SHALL remain on the name line rather than following the detail down. The name line then carries only the marker, the tool name, and the status, which places the status in a near-constant column across split blocks.

The inline form SHALL NOT right-align the status (a wrapped right-aligned segment lands at column 0 and breaks the gutter); it flows after the name so narrow terminals soft-wrap it instead. This holds for the split form too — removing the detail from the name line shortens that line but does not make right-alignment safe. Both placements SHALL be pinned by frame-assertion render tests, including a sidebar-open-width (40-column) sweep.

#### Scenario: Live tool call renders on one line

- **WHEN** a tool call without a result renders (running or finished) and its detail fits the available width
- **THEN** the name, detail, and status share one line — `▸ name detail  ✓ ok · 14ms` — with a `space.md` gap before the status

#### Scenario: A result keeps the completion line

- **WHEN** a tool block renders with a `result`
- **THEN** the result renders in the `<code>` panel and the status renders as a completion line beneath it, as before

#### Scenario: The status stays on the name line when the detail reflows

- **WHEN** a tool call's detail does not fit and drops to a continuation row
- **THEN** the status renders on the name line beside the tool name, not on the continuation row

#### Scenario: The gallery pins both placements

- **WHEN** the design gallery renders the tool-block exhibits
- **THEN** it shows the inline form and the completion-line form via explicit `inlineStatus` values

### Requirement: Message block renders all part kinds exhaustively

`MessageBlock` SHALL render an assistant turn's parts by switching on the part discriminant
(`part.type`) for each kind in the extended `Part` union — text, thinking, tool-call, file-edit,
plan-card, run-card, presentation, openable-card — delegating to the matching block renderer. The
harness-sourced kinds render live data: the tool-call block renders real tool activity (name,
running/finished/error outcome, duration), and the run-card block renders the run's identity
together with its **live lifecycle state**, resolved by looking the run up by the `runId` the part
already carries rather than from any new persisted field. The plan-card block
renders plan id, title, and a hand-rolled ASCII dependency graph of its steps — steps laid out by
topological depth, one box per step, edges drawn from each step's `depends_on` — composed as a
string and rendered through a `<text>` renderable (no custom cell drawing); it falls back to a flat
per-step list when `steps` is empty/absent or graph rendering fails (a `Result`), and its steps are
openable to a detail view. The graph SHALL depict dependency structure only and SHALL carry no run
status: independent steps drawn side by side assert that neither depends on the other, never that
they run concurrently (the harness resource-budget scheduler may serialize them). The presentation block renders text-shaped
`show_user` content inline through the existing `<markdown>` renderable (`markdown` bodies
directly; `code` as a fenced block; `table` as a markdown table). The openable-card block renders
pixel-shaped content as a card: optional title, one row per entry (the open-affordance marker from
`GLYPHS`, name, optional caption), the resolved path, and a degraded state for missing entries — the
row marker signals openability rather than content kind (see "The openable card's marker column
signals openability, not content kind"). Card parts carry
only primitive fields extracted at receipt, never harness objects — the plan-card part carries each
step's `id`, `name`, `agent`, `depends_on`, and the detail fields (`question`,
`acceptance_criteria`, `constraints`, `caveats`, `resources`, `track`, `step_type`), each deep-copied
at receipt. A conversation part with no
dedicated renderer SHALL render a one-line tagged mention (observed, not silently swallowed). The
switch SHALL have a `never`-typed default branch so that adding a new part kind without a renderer
fails compilation. New block visuals SHALL enter the design gallery.

#### Scenario: Each part kind renders its block

- **WHEN** a message contains a text, thinking, tool-call, file-edit, plan-card, run-card, presentation, or openable-card part
- **THEN** `MessageBlock` renders the corresponding block

#### Scenario: A plan card renders a dependency graph

- **WHEN** a plan-card part carries steps whose `depends_on` edges form a branching, merging DAG
- **THEN** the plan-card block renders an ASCII graph laying the steps out by dependency depth with box-drawing edges connecting each step to its dependencies

#### Scenario: Independent steps do not imply concurrency

- **WHEN** two steps share a dependency depth and neither lists the other in `depends_on`
- **THEN** they render side by side with no edge between them, and the block shows no run status or execution-order claim

#### Scenario: A degenerate plan falls back to the list

- **WHEN** a plan-card part has an empty/absent `steps` array, or graph rendering returns an error
- **THEN** the plan-card block renders the flat per-step list instead of the graph, without crashing

#### Scenario: A step opens its detail

- **WHEN** the user opens a step of the rendered plan
- **THEN** a detail view shows that step's `question`, `acceptance_criteria`, `constraints`, `caveats`, `resources`, `agent`, and `depends_on`

#### Scenario: Live tool activity renders as a block

- **WHEN** the agent runs a tool during a turn
- **THEN** the stream shows the tool block with the tool's name while running and its outcome (with duration) when finished

#### Scenario: A run card tracks its run

- **WHEN** a run card's run is active
- **THEN** the card shows that run's live progress, updating as the run advances

#### Scenario: A synthesized table renders inline

- **WHEN** the agent calls `show_user(kind: "table")` with headers and rows
- **THEN** the stream renders the table inline through the markdown renderable, with no open step

#### Scenario: A chart renders as an openable card

- **WHEN** the agent calls `show_user(kind: "echart")`
- **THEN** the stream shows an openable card with the title and resolved presentations-file path, and the design gallery carries an exhibit of the card's states (openable, missing, degraded)

### Requirement: Reasoning is collapsed by default

The thinking/reasoning block SHALL render collapsed by default, showing the marker and a duration/summary, with an affordance to expand the full reasoning body.

#### Scenario: Collapsed then expanded

- **WHEN** a thinking block first renders
- **THEN** the reasoning body is hidden behind an expand affordance, and expanding it reveals the italic reasoning text

### Requirement: Block renderers are domain-agnostic widgets in components/

The stream-block renderers (welcome, thinking, tool-call, run/task, diff, error) are reusable presentational widgets, NOT shell-composition, and SHALL live in `src/tui/components/` (one per file), taking **primitive props** only — they SHALL NOT import the `Part` union or any `src/types/`, `src/db/`, or `src/modules/` code. The domain `Part` → primitive-props mapping SHALL live in `MessageBlock` in `src/tui/layout/` (the one domain-coupled bridge). This keeps `src/tui/layout/` reserved for the shell frame (status bar, sidebar, input bar, the message-block mapper) and the block widgets reusable.

#### Scenario: A block widget is domain-agnostic

- **WHEN** a block widget (e.g. `ToolBlock`, `DiffBlock`) is defined
- **THEN** it resides in `src/tui/components/`, accepts primitive props, and imports nothing from `src/types/`/`src/db/`/`src/modules/`

#### Scenario: The mapper bridges Part to widgets

- **WHEN** an assistant turn contains non-text parts
- **THEN** `MessageBlock` (in `layout/`) switches on the part kind and passes primitive props to the matching `components/` widget

### Requirement: Embedded opentui renderables receive themed colors

Every opentui renderable a block embeds that can paint text or color (`<code>`, `<diff>`, `<markdown>`) SHALL receive its colors from the active theme at the call site; relying on an opentui built-in default color (default foreground `#FFFFFF`, diff bands `#1a4d1a`/`#4d1a1a`, line numbers `#888888`, signs `#22c55e`/`#ef4444`) is a violation. Concretely: `<code>` SHALL receive `fg={theme().fg}` in addition to `syntaxStyle` (with zero tree-sitter highlights, `CodeRenderable` paints via `textBuffer.setText()` using the renderable's own default foreground, bypassing the syntax-style `"default"` scope — the prop is not redundant); `<diff>` SHALL receive `fg`, `syntaxStyle`, `addedBg={theme().diffAddedBg}`, `removedBg={theme().diffRemovedBg}`, `addedSignColor={theme().success}`, `removedSignColor={theme().error}`, and `lineNumberFg={theme().fgMuted}`; `<markdown>` SHALL receive `fg` and `syntaxStyle` (its pipe-table cells are covered by the syntax style's `"default"` scope, since opentui does not forward `fg` to its table child, and the chrome it draws itself — blockquote bars, horizontal rules, and pipe-table frames — is covered by the `"conceal"` scope).

This obligation SHALL extend to the block's **own** `<text>` elements, not only to the renderables it embeds. The same `#FFFFFF` default reaches a `<text>` that carries no `fg`, and reaches any `<Bold>`/`<Italic>`/`<Underline>`/`<Dim>` that has no colored ancestor — so a block's title, label, and hint rows SHALL each resolve an explicit theme foreground, by an `fg` prop on the `<text>` or by wrapping their content in `<Fg>`/`<Reverse>`. A block is compliant only when *every* span it paints resolves a theme color, whether that span is drawn by an embedded renderable or by the block itself.

One opentui default is out of the embedder's reach and is a **known exception**: when `<diff>` fails to parse a patch it renders its own error line with a hardcoded `#ef4444`, on a private renderable with no option to override it. The requirement above therefore governs every successfully-parsed diff; a malformed patch may show that one unthemed line.

#### Scenario: Tool results are readable in light themes

- **WHEN** a tool result (e.g. a data-profile report with plain-text data rows) renders in `ToolBlock` under a light theme
- **THEN** un-highlighted result text renders in the theme's `fg` against the block's background at ≥4.5:1 — never white-on-light

#### Scenario: A block's own title text is themed

- **WHEN** a stream block renders its own title, label, or hint row under a light theme
- **THEN** that text resolves an explicit theme foreground at ≥4.5:1, never the renderable's white default

#### Scenario: Diff blocks are themed in both modes

- **WHEN** a `DiffBlock` renders a well-formed patch under any built-in theme
- **THEN** context lines use the theme's `fg`, added/removed row bands use `diffAddedBg`/`diffRemovedBg`, signs use `success`/`error`, and line numbers use `fgMuted` — no opentui default color is visible in either mode

#### Scenario: A malformed patch may show the one unthemed line

- **WHEN** `<diff>` cannot parse the patch it was given
- **THEN** it renders its own error line in opentui's hardcoded `#ef4444`, which the embedder cannot override — the single documented exception to this requirement

#### Scenario: Theme switch recolors embedded renderables

- **WHEN** the active theme changes while a tool result or diff is on screen
- **THEN** the embedded renderable's colors follow the new theme on the next frame (the props read `theme()` in a tracking scope)

### Requirement: Design gallery surfaces every state from mock fixtures

The system SHALL provide a `DesignGallery`, reachable via a `view.design-gallery` command, that renders all eight block states from the mock fixtures. It SHALL drive the block widgets (and `MessageBlock`) directly, bypassing the live conversation store and event bus, so no mock data leaks into a real session.

#### Scenario: Gallery renders all states without touching the store

- **WHEN** the `view.design-gallery` command opens the gallery
- **THEN** every block state renders from the mock fixtures, and the live conversation store / event bus is not mutated

### Requirement: The openable card's marker column signals openability, not content kind

The openable card's row marker SHALL answer exactly one question — does this row open, or is it broken — and SHALL NOT encode content kind.

- Every openable row, including the reveal-containing-folder row, SHALL render `GLYPHS.arrowUpRight` (`↗`, U+2197) in the `accent` role: the conventional "opens outside this surface" affordance, and an honest description of what every row in the card does. The folder row remains distinguished by its `fgMuted` label and its position after the entry rows.
- A degraded row (a missing file, or a failed preview) SHALL render `GLYPHS.cross` (`✗`) in the `error` role, so failure contrasts with the affordance instead of reading as one more kind.
- The card title SHALL NOT carry a leading marker glyph. A bold title above indented rows already reads as a group, and the previously-used filled circle carried no information.

Content kind SHALL be conveyed by the entry's name and file extension, which distinguish kinds more reliably than a single-cell glyph can, rather than by the marker. Consequently the content-kind icon vocabulary SHALL be removed rather than remapped: `OpenableIcon`, the `icon` field on `OpenableEntry` and on the block's row-view type, and the `iconForPath` derivation are deleted, since with a uniform marker the field has no reader and a field with no reader is worse than no field. No harness payload carried `icon` — it was derived CLI-locally from the file extension plus four hardcoded call sites — so no wire contract changes. Persisted `Part` rows are read through an unchecked `JSON.parse(...) as Part` cast with no schema validation, so previously-written rows retaining an `icon` key SHALL deserialize unchanged with the stale key ignored.

The rationale is vocabulary collision: the previous marker set drew every one of its shapes from meanings already in use elsewhere — the filled circle is the plan-card marker, the multi-select selected state, the active radio dot, the chat `ready` status and three sidebar run states; the half-filled circle is thinking, booting, and ask-pending; the right triangle is the tool-running marker *and* the folder affordance inside this same card. Stacking a title circle above a half-circle chart row produced two near-identical adjacent glyphs carrying unrelated meanings.

#### Scenario: An openable entry shows the open affordance

- **WHEN** an openable card renders an entry that resolves to a path
- **THEN** the row's marker is `↗` in the `accent` role, regardless of whether the entry is a chart, an image, a document, or a report

#### Scenario: A degraded entry is visually distinct from an openable one

- **WHEN** an openable card renders an entry whose target is missing or whose preview failed
- **THEN** the row's marker is `✗` in the `error` role and its reason renders in the `error` role

#### Scenario: The folder affordance shares the open vocabulary

- **WHEN** a multi-file gallery renders its reveal-containing-folder row
- **THEN** that row also renders `↗`, and is distinguished from the entry rows by its muted label and trailing position rather than by a different glyph

#### Scenario: The card title carries no bullet

- **WHEN** an openable card renders with a title
- **THEN** the title renders as bold text with no leading marker glyph, at the theme foreground

#### Scenario: The gutter constraint still holds

- **WHEN** `↗` renders in a card row
- **THEN** it occupies a single terminal cell, so column alignment with the surrounding blocks is preserved and no double-width or emoji glyph is introduced

### Requirement: Running step rows render a compact elapsed age

The run block SHALL render a compact relative age (the `Date.relativeAge`
vocabulary) beside a step row's label when and only when the row's state is
`running` and a start time is provided, in the muted information tier
(≥ 4.5:1). Queued, done, and failed rows SHALL NOT render an age, and a running
row without a start time SHALL render unchanged. The age applies in every run
block mount — the sidebar progress embed (age ticks at the sidebar's poll
cadence), the run-detail dialog (age elapsed at the moment the dialog was
opened), and the design-gallery exhibit.

#### Scenario: A running row shows its age

- **WHEN** the run block renders a `running` step view carrying a start time
- **THEN** the row shows the step label followed by a muted compact relative age
  (e.g. `4m12s`)

#### Scenario: Non-running rows never show an age

- **WHEN** the run block renders done, failed, or queued step views
- **THEN** no age is rendered on those rows, whether or not a start time is
  present

### Requirement: The run card settles into a terminal record

The run-card block SHALL render the launch record — the run, its title, and its identity — and,
once its run reaches a terminal status, a compact outcome line carrying the terminal status, the
completion count, and the duration, with the failure reason when it did not succeed.

The card SHALL NOT carry a live progress meter at any point in its life. Live run progress belongs
to the sidebar RUNS section and the activity panel; a meter here puts the same `done/total`
figure on screen three times for one run, and the panel's own counts are deliberately rendered as
bare text precisely so that two surfaces do not read as two widgets showing one run — an argument
that fails the moment a third meter exists. The card's role is the conversation's memory of a
launch, which is a record, not an instrument.

The card SHALL NOT be hidden or removed on completion. Run cards are reconstructed when a
transcript is reloaded, so a card that disappeared would erase the launch from the conversation's
history; and signalling completion by making a widget vanish is the defect this work exists to
remove.

A card whose run cannot be resolved SHALL render its identity and say so, never a fabricated
status.

#### Scenario: A launched run's card is a record, not an instrument

- **WHEN** a card's run is still active
- **THEN** the card shows the launch record with no progress meter, and live progress is read from the panel or the rail

#### Scenario: A completed run's card becomes an outcome line

- **WHEN** the run behind a rendered card completes
- **THEN** a compact line states the run, its terminal status, its counts, and its duration

#### Scenario: A failed run's card carries the reason

- **WHEN** the run behind a rendered card fails
- **THEN** the settled card is rendered in the error tone and carries the failure reason

#### Scenario: The card survives reload as a truthful record

- **WHEN** a transcript containing a finished run's card is reloaded
- **THEN** the card renders its settled outcome, not a placeholder and not a live meter

#### Scenario: One live progress figure per run on screen

- **WHEN** a run is active and its card, the rail, and the panel are all visible
- **THEN** the progress meter appears once, in the rail, and the card contributes no meter

#### Scenario: An unresolvable run is not faked

- **WHEN** a card's run cannot be found in the ledger
- **THEN** the card shows its recorded identity and an unavailable state rather than inventing a status

### Requirement: A running tool block shows its sub-agent's activity

While a tool call is running, the tool block SHALL show a single subordinate line describing what
the innermost sub-agent working inside that call is currently doing. When the tool call finishes,
that line SHALL disappear, leaving the block's ordinary outcome and duration.

Sub-agent events SHALL be routed to their originating tool block rather than rendered as
transcript-level blocks. A sub-agent's iterations and tool calls are numerous, and emitting them
into the transcript root would bury the conversation; suppressing them entirely — the current
behaviour — makes a long tool call indistinguishable from a wedged one. Only the innermost
activity SHALL be shown, one line at a time.

#### Scenario: A long tool call reports what it is doing

- **WHEN** a tool call spawns a sub-agent that runs for an extended period
- **THEN** the tool block shows a subordinate activity line that updates as the sub-agent works

#### Scenario: The activity line leaves on completion

- **WHEN** the tool call finishes
- **THEN** the subordinate line is gone and the block shows its outcome and duration

#### Scenario: Sub-agent events do not enter the transcript root

- **WHEN** a sub-agent emits iterations and tool events
- **THEN** no transcript-level block is created for them

### Requirement: A running tool block shows the progress of its call

A `data-tool-progress` frame of the root agent MUST set the activity line of the running tool block of its `toolUseId` to the text of the frame. The frame MUST NOT add a part to the transcript. The line leaves on completion, the same as the line of a sub-agent.

#### Scenario: A download reports its bytes

- **GIVEN** a running `download_ref` block
- **WHEN** a `data-tool-progress` frame for that call gives `a.gmt: 1.0 MB of 4.0 MB`
- **THEN** the block shows that text on its activity line, and the transcript holds no part of the frame

### Requirement: A tool block reflows a detail that does not fit

`ToolBlock` SHALL take an optional `detail` string describing what the call is doing, and SHALL render it in a muted role. The detail SHALL render on the name line when it fits the available width, and SHALL otherwise render on one row indented by `space.md`. The detail SHALL NOT be truncated in either form.

The block SHALL derive the available width from `useTerminalDimensions()`, subtracting the sidebar rail, the gutter, and the block's own spacing. The subtraction SHALL assume the sidebar is present. An over-subtraction costs one unnecessary row; an under-subtraction produces a soft wrap at column 0, which breaks the fixed gutter — so the measurement SHALL be biased toward splitting early.

The detail is one opaque display string owned by the harness. The block SHALL NOT split it, key on its contents, or derive fields from it.

#### Scenario: A short detail stays on the name line

- **GIVEN** a tool block whose detail fits the available width
- **WHEN** it renders
- **THEN** the detail follows the tool name on the same line

#### Scenario: A long detail reflows whole

- **GIVEN** a tool block whose detail is a workspace path longer than the available width allows
- **WHEN** it renders
- **THEN** the detail appears in full on an indented continuation row, with no ellipsis and no truncation

#### Scenario: The split point is width-dependent and swept by tests

- **GIVEN** one tool block fixture whose detail crosses the fitting boundary
- **WHEN** the render tests sweep terminal widths including the 40-column sidebar-open case
- **THEN** the fitted form and the split form are each asserted at a width that produces them

#### Scenario: A block with no detail is unchanged

- **GIVEN** a tool block with no `detail`
- **WHEN** it renders
- **THEN** it produces one line, exactly as it does without the field

### Requirement: A denied call renders as a soft state, not a fault

The tool-call status set SHALL be `running | ok | error | denied`. `denied` SHALL render `GLYPHS.warning` in the `warning` role with the label `denied`.

A denial is the user's own decision to refuse an approval, not a failure of the tool. Rendering it with the error glyph tells the user their choice went wrong. `GLYPHS.warning` is defined as a soft state weaker than `GLYPHS.cross`, which is what a refusal is; no new glyph is introduced.

#### Scenario: A refused approval reads as denied

- **GIVEN** a tool call whose approval request was rejected
- **WHEN** its block renders
- **THEN** it shows the warning glyph in the warning role with the label `denied`, not the error glyph

#### Scenario: The denied state has distinct span color

- **WHEN** the render tests capture spans for the denied status
- **THEN** the status span resolves the `warning` role, distinct from both `success` and `error`, on a light theme as well as a dark one

#### Scenario: The gallery pins the denied state

- **WHEN** the design gallery renders the tool-block exhibits
- **THEN** it shows a denied call beside the ok, running, and error states

### Requirement: The compaction block shows the progress and the divider

`MessageBlock` MUST render a compaction part through one compaction block. The block MUST render one of two forms:

- The status `running` renders one muted line: `Summarizing earlier conversation…`.
- A terminal status renders a divider: a full-width row with a horizontal rule on each side of a muted label.

The label of `done` is `Summarized earlier conversation`, then the tokens before and after, then the duration. The label of `failed` is `Could not summarize earlier conversation`. When the part carries the tokens after, the label of `failed` also says that the oldest turns left the context, with the two token figures.

The block MUST take each color from `theme` and each glyph from `GLYPHS`. It MUST format each token figure with `formatTokens()` and the duration with `Date.formatDuration`. It MUST separate the facts of a label with the shared separator.

A `system` message whose only part is a compaction part MUST render the divider with no left rule. Thus the divider spans the transcript, as the mark between the summarized part of the conversation and the rest.

The design gallery MUST carry an exhibit of each form: running, done, failed with a drop, and failed with no drop.

#### Scenario: A running compaction shows one line

- **WHEN** a compaction part has the status `running`
- **THEN** the block shows `Summarizing earlier conversation…` in a muted color, and no rule

#### Scenario: A done compaction shows the divider

- **GIVEN** a compaction part with the status `done`, 162,000 tokens before, 14,000 tokens after, and a duration of 21 seconds
- **WHEN** the block renders
- **THEN** it shows a full-width rule with `Summarized earlier conversation`, the two token figures, and the duration

#### Scenario: A failed compaction with a drop names the drop

- **GIVEN** a compaction part with the status `failed` and the tokens after
- **WHEN** the block renders
- **THEN** the divider says that the summary failed and that the oldest turns left the context, with the two token figures

#### Scenario: The divider of a reload has no event rule

- **GIVEN** a `system` message whose only part is a compaction part
- **WHEN** `MessageBlock` renders it
- **THEN** the divider renders with no left rule and no turn marker

#### Scenario: The label is legible on a light theme

- **GIVEN** the `github-light` theme
- **WHEN** the block renders each form
- **THEN** each span of the label resolves a theme color, and no span falls back to the white default

### Requirement: A plan approval renders as one line of its event entry

`MessageBlock` MUST render a `data-plan-approval` part as the one text line `Approved <planId>.`, through the markdown body of the block. The part rides a `system` message, thus the line renders inside the event entry, beside the run card of the record. The line needs no new block visual.

#### Scenario: A reloaded approval shows its line and its run card

- **GIVEN** a `system` message with a `data-plan-approval` part of `pln-0000000a` and a `data-run-card` part
- **WHEN** `MessageBlock` renders the message
- **THEN** the event entry shows `Approved pln-0000000a.` and the run card

### Requirement: The analogy report renders as a block that a click expands

The TUI MUST render a `data-analogy-report` part as an analogy report block. The block MUST start collapsed, and a click on its header line MUST toggle it between the collapsed and the expanded state. The toggle changes only the view of the block. It sends no request.

The header MUST give the count of distinct target domains and the count of analogies with solutions. The collapsed block MUST show the problem summary, each analogy by its domain and title, and the title of each solution. The expanded block MUST also show the object mappings of each analogy, and the relevance and the sources of each solution.

An analogy with `coverage` other than `available` MUST show its coverage state on its line. `search_failed` MUST use the `error` role. `queried_no_data` and `not_loaded` MUST use the `fgMuted` role. An `extraction-failed` envelope MUST render as the error block of the design system, with the message of the error as its detail.

The design gallery MUST show the full report, a report with partial coverage, the failure state, and the collapsed and the expanded state.

#### Scenario: The block starts collapsed

- **WHEN** an assistant turn contains a `data-analogy-report` part with a report
- **THEN** the block shows the header, the problem summary, the analogy titles, and the solution titles
- **AND** it does not show the object mappings, the relevance, or the sources

#### Scenario: A click toggles the block

- **GIVEN** a collapsed analogy report block
- **WHEN** the user clicks its header line
- **THEN** the block shows the object mappings, the relevance, and the sources
- **AND** a second click collapses the block again

#### Scenario: Partial coverage shows on each analogy

- **WHEN** a report holds an analogy with `coverage: "search_failed"` and an analogy with `coverage: "not_loaded"`
- **THEN** the first analogy shows its state in the `error` role, and the second analogy shows its state in the `fgMuted` role

#### Scenario: An extraction failure shows its message

- **WHEN** the part carries an `extraction-failed` envelope
- **THEN** the block shows the failure state with the message of the error, and no header click toggles it

### Requirement: The plan card shows the grounding of the plan

The reader of a plan card MUST copy the grounding of each step into primitive fields. It MUST join each claim id to the claim view of the card by the id and the snapshot digest. Thus a view of the same id in a different release does not match. The sources of the rules MUST dedupe by their reference, and a DOI compares in lower case. When a step has a grounding, the plan-card block MUST show one line under the plan body. The line gives the count of the grounded steps and of the flagged steps, and the knowledge release. A plan with no grounded step MUST show no line.

The reader MUST copy the departures of each step. It MUST show each setting as the run binds it. A setting with a departure value MUST show that value, with the source `departure from <claim id>`. A setting that a departure does not apply MUST keep its value, with the source `not applied: departure from <claim id>`. An empty list value MUST show as `[]`, and an empty string value MUST show as `""`. Thus an empty value of the plan does not read as an absent value.

#### Scenario: A plan with grounded steps shows one line

- **GIVEN** a plan card of three steps, one grounded and one flagged, both at the release `sha256:71ac`
- **WHEN** the plan-card block renders
- **THEN** the block shows `grounding: 1 of 3 steps grounded · 1 flagged · knowledge release sha256:71ac`

#### Scenario: A plan with no grounding shows no line

- **WHEN** the plan-card block renders a plan whose steps have no grounding
- **THEN** the block shows no grounding line

#### Scenario: A setting with a departure

- **GIVEN** a plan card whose step holds `n_top_genes_pca = 500` and a departure from `R-0001@e7d0` that gives 364
- **WHEN** the reader reads the card
- **THEN** the setting shows 364 with the source `departure from R-0001@e7d0`

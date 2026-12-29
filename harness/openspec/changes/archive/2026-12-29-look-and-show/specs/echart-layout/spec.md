## MODIFIED Requirements

### Requirement: The in-spec title is stripped

The harness SHALL delete the `title` property from every echart spec, always — the
heading of a chart shows outside of it, so an in-spec title is a genuine
duplicate render. The stripped `title.text`, when it is a string, SHALL survive only
as a fallback seed for the download filename.

Because the whole `title` object is stripped, `title.subtext` is not a place to put
anything.

#### Scenario: An authored title is removed

- **WHEN** a spec carrying `title: { text: "Gene Expression", subtext: "padj < 0.05" }` is normalized
- **THEN** the output SHALL have no `title` property, and the `subtext` SHALL be gone with it

### Requirement: A save-as-image toolbox is injected

The harness SHALL inject `toolbox.feature.saveAsImage` with `type: "png"` and a
kebab-case `name`, filling only what the author left unset. The filename SHALL be
derived from the title of the chart, falling back to the stripped in-spec
`title.text`, then to `"chart"`. Placement `right: 0, top: 0` SHALL be added only when
the author declared no placement of their own (`left`/`right`/`top`/`bottom`) —
adding one on top of an authored placement would fight it. An array-valued `toolbox`
SHALL be left alone.

#### Scenario: Filename derives from the card title

- **WHEN** a spec with the card title "HMGCR — VST Expression" is normalized
- **THEN** `toolbox.feature.saveAsImage` SHALL be `{ type: "png", name: "hmgcr-vst-expression" }`

#### Scenario: No title anywhere falls back to "chart"

- **WHEN** a spec with no title of the chart and no in-spec title is normalized
- **THEN** `saveAsImage.name` SHALL be `"chart"`

#### Scenario: An authored toolbox placement is respected

- **WHEN** the authored `toolbox` already sets `left: 20`
- **THEN** `right: 0, top: 0` SHALL NOT be added

### Requirement: Two layout rules are deliberately not normalized

The harness SHALL NOT add a `dataZoom` slider for a high-category chart, and SHALL NOT
abbreviate long category labels. Both are deliberate omissions, not gaps:

- A `dataZoom` slider is ECharts' own escape hatch above ~20 categories, but injecting
  one rewrites the chart's interaction model and its vertical budget. A 90° rotation is
  the mutation that cannot surprise, so that is what `>20` categories get. An agent that
  genuinely wants a slider SHALL author one; normalization leaves it in place.
- Abbreviating labels over ~15 characters requires an `axisLabel.formatter` **function**,
  which cannot be expressed in a JSON spec — the only representation that a tool carries.
  There is nothing for the normalizer to write, so label length is left to the author, who
  can shorten the category values themselves.

#### Scenario: No slider is injected above 20 categories

- **WHEN** a 25-category spec with no `dataZoom` is normalized
- **THEN** the output SHALL carry no `dataZoom`, and the x labels SHALL be rotated 90° instead

#### Scenario: Long labels are not rewritten

- **WHEN** a spec whose category labels exceed 15 characters is normalized
- **THEN** no `axisLabel.formatter` SHALL be injected and the labels SHALL be left verbatim

## REMOVED Requirements

### Requirement: The picture and the card of a chart have one layout
**Reason**: No tool takes an option for a card any more. A stored card keeps the option that it has.
**Migration**: A stored card of an old tool stays readable.

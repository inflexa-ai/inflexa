# echart-layout Specification

## ADDED Requirements

### Requirement: The picture and the card of a chart have one layout

The harness SHALL apply `normalizeEchartSpec` to the `spec` of every
`kind: "echart"` presentation card, inside `buildPresentationCardData`, and to the
option that `draw_chart` draws. The card `id` SHALL stay keyed to the chart that the
agent wrote, thus a change of a layout rule does not move the id. Every other card
kind SHALL pass through untouched.

#### Scenario: The look and the card have one option

- **GIVEN** a chart that `draw_chart` drew
- **WHEN** `show_user` shows it
- **THEN** the option of the card SHALL deep-equal the option of the picture, without the rows of its data file

#### Scenario: A non-echart card is not touched

- **WHEN** a `markdown` or `table` presentation card is built
- **THEN** its content SHALL be carried through unchanged

### Requirement: Normalization is pure and idempotent

Normalization SHALL be pure: the input spec is never mutated, and modified branches
are copy-on-write. It SHALL be idempotent: `normalize(normalize(x))` SHALL deep-equal
`normalize(x)`.

#### Scenario: Normalization is idempotent

- **WHEN** an already-normalized spec is normalized again
- **THEN** the result SHALL deep-equal the input

## REMOVED Requirements

### Requirement: The harness normalizes every echart spec at card construction

**Reason**: A reload shows the stored card, and no reload builds a card again.
**Migration**: None. "The picture and the card of a chart have one layout" holds the rules that stay.

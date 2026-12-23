# structure-presentation Specification

## ADDED Requirements

### Requirement: The card of a structure comes from the parse of its URL

For `kind: "structure"`, `buildPresentationCardData` MUST run `parseStructureUrl` over the input `url`, and it MUST construct the content from the parse. It MUST NOT spread the raw input. If the parse is `null`, the builder MUST return `null`. The card `id` MUST stay keyed to the raw input.

#### Scenario: Two calls with one URL give one card id

- **WHEN** the agent calls `show_user(kind: "structure", url)` two times with the same input
- **THEN** the content of the two cards deep-equals, and their ids match

#### Scenario: A refused URL builds no card

- **WHEN** the builder is given `{ kind: "structure", url: "https://example.org/model.pdb" }`
- **THEN** it returns `null`

#### Scenario: A stray field does not ride along

- **WHEN** the input also carries `body` or `spec`
- **THEN** the built content holds exactly `kind`, `format`, `url`, `provider`, `accession`, and `version`

## REMOVED Requirements

### Requirement: The card builder normalizes a structure and refuses what the grammar refuses

**Reason**: A reload shows the stored card, and no reload builds a card again.
**Migration**: None. "The card of a structure comes from the parse of its URL" holds the rules that stay.

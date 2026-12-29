## ADDED Requirements

### Requirement: show takes a structure of AlphaFold DB by its URL

A view of the kind `structure` whose `path` is the URL of a model file of AlphaFold DB MUST give one `data-presentation` card, with the content from the parse of the URL. The content MUST hold exactly `kind`, `format`, `url`, `provider`, `accession`, and `version`. The agent gives the `pdbUrl` or the `cifUrl` that `alphafold_prediction` returned. Each other URL MUST be refused with a reason, and no card. The id of the card MUST come from the title and the URL, thus the same call gives the same card. A structure file of the project has a path, and it shows as each other file.

#### Scenario: An AlphaFold URL becomes a card

- **WHEN** the agent shows a structure with the `cifUrl` of the tool and a title
- **THEN** the turn emits one `data-presentation` part with the structure, and the result says that the person got a card that they open

#### Scenario: A foreign URL

- **WHEN** the agent shows a structure with the path `https://files.rcsb.org/download/1YCR.cif`
- **THEN** no card shows, and the reason says that only a model file of AlphaFold DB shows by its URL

#### Scenario: The same call two times

- **WHEN** the agent shows one URL two times with the same title
- **THEN** the two cards have one id

## REMOVED Requirements

### Requirement: show_user accepts a structure by URL and reports a refused source as data
**Reason**: `look` and `show` replace the tools `draw_chart`, `show_user`, `show_file`, and `show_plan`.
**Migration**: None.

### Requirement: The card of a structure comes from the parse of its URL
**Reason**: The rule is a part of "show takes a structure of AlphaFold DB by its URL".
**Migration**: None.

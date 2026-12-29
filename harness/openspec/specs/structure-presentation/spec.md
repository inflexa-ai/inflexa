# structure-presentation Specification

## Purpose
How the agent shows a predicted protein structure from AlphaFold to the user. `show` takes a structure by its URL, and one shared grammar admits only a versioned AlphaFold model file. The card builder makes the content from the parse, and it refuses each URL that the grammar refuses.

## Requirements

### Requirement: A structure presentation kind names one versioned AlphaFold model file

`PresentationContent` MUST carry a `structure` member of the shape `{ kind: "structure"; format: "pdb" | "mmcif"; url: string; provider: "alphafold"; accession: string; version: number }`. The `url` is the coordinate file that the card shows. The `format` comes from the URL. The `accession` and the `version` are the values that the harness derived from the URL. The `version` is the model version that was shown, and a host MUST NOT rewrite it. The Zod schema in `contracts/schemas/chat-parts.ts` MUST mirror the member. The new module MUST import only `zod` or a module under `contracts/`, thus `contracts/` stays a leaf.

#### Scenario: The wire shape validates

- **WHEN** `{ kind: "structure", format: "mmcif", url: "https://alphafold.ebi.ac.uk/files/AF-P38398-F1-model_v6.cif", provider: "alphafold", accession: "P38398", version: 6 }` is validated against `PresentationContentSchema`
- **THEN** it parses, and `version` is a positive integer

#### Scenario: A missing derived field is rejected

- **WHEN** a `structure` content without `accession` or without `version` is validated
- **THEN** the schema rejects it

### Requirement: Admission is a path grammar over one host, shared with the host

`contracts/structure-source.ts` MUST export `parseStructureUrl(url: string): StructureSource | null`. The function MUST admit exactly a URL with the scheme `https`, the host `alphafold.ebi.ac.uk`, the path `/files/AF-{accession}-F{n}-model_v{k}.pdb` or `.cif`, no query, and no fragment. For an admitted URL it MUST return `{ provider: "alphafold", accession, version: k, format, url }`, with the `format` `pdb` for `.pdb` and `mmcif` for `.cif`. For each other input it MUST return `null`. The module MUST also export `alphafoldEntryUrl(accession)` and `alphafoldPredictionUrl(accession)`. Thus a host derives the entry page and the re-resolution endpoint from the card, and not from its own string.

#### Scenario: Both AlphaFold formats admit

- **WHEN** `parseStructureUrl` is given `https://alphafold.ebi.ac.uk/files/AF-P69905-F1-model_v6.pdb` and then the `.cif` sibling
- **THEN** both return a source with `accession: "P69905"`, `version: 6`, and `format` `pdb` then `mmcif`

#### Scenario: An isoform accession admits

- **WHEN** the path names `AF-P38398-2-F1-model_v6.cif`
- **THEN** the source carries `accession: "P38398-2"`

#### Scenario: The same host outside the grammar refuses

- **WHEN** the URL is the prediction API (`/api/prediction/P38398`), the PAE image (`…-predicted_aligned_error_v6.png`), the binary `.bcif`, or a file URL with a query string
- **THEN** `parseStructureUrl` returns `null`

#### Scenario: A different host or scheme refuses

- **WHEN** the URL uses `http`, or names a host other than `alphafold.ebi.ac.uk`
- **THEN** `parseStructureUrl` returns `null`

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

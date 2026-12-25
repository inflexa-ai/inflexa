## MODIFIED Requirements

### Requirement: The search client obeys the absence policy of UniProt

`searchProteins` MUST live in `harness/src/tools/lib/uniprot-client.ts`. Each field of the search schema MUST carry `.optional()`,
because UniProt omits the key of an absent value and never sends null. The
schema MUST be exported, so that the golden-fixture table drives it.

#### Scenario: An entry that omits the optional keys still maps

- **WHEN** a result row omits `genes` and `comments`, as `Q6ZQY7` does
- **THEN** the mapped protein carries empty `geneNames`, a null `function`, and empty `subcellularLocations`

#### Scenario: A submitted name stands in for a recommended name

- **WHEN** a TrEMBL row carries `submissionNames` and no `recommendedName`, as `X5D778` does
- **THEN** `proteinName` reads the submitted name, and it is not null

#### Scenario: A TrEMBL row reports reviewed false

- **WHEN** `entryType` reads `UniProtKB unreviewed (TrEMBL)`
- **THEN** `reviewed` is false, because the client matches `unreviewed` before it matches `reviewed`

#### Scenario: A Swiss-Prot row reports reviewed true

- **WHEN** `entryType` reads `UniProtKB reviewed (Swiss-Prot)`
- **THEN** `reviewed` is true

#### Scenario: A repeated location is kept once

- **WHEN** UniProt splits the subcellular locations over more than one comment and repeats one of them
- **THEN** `subcellularLocations` holds each distinct location one time, in the order UniProt lists them

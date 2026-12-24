## ADDED Requirements

### Requirement: A weak note is no hit by meaning

A search by meaning SHALL give no hit by meaning whose cosine similarity is below the lowest similarity of the embedding model. For a model with no such value, it SHALL give at most the 5 nearest hits by meaning. The hits by words SHALL take the places that this leaves free, and a hit by words SHALL stay at each similarity. The rule SHALL be the same for an agent and for a host.

#### Scenario: A text that fits nothing
- **GIVEN** a model with the lowest similarity 0.6, and notes that are all below it for the text
- **WHEN** a person searches by meaning, and no file holds the words
- **THEN** the search gives no hit

#### Scenario: Only the near notes
- **GIVEN** a model with the lowest similarity 0.6, and notes at 0.9, 0.6, and 0.5
- **WHEN** a person searches by meaning
- **THEN** the hits by meaning are the notes at 0.9 and 0.6

#### Scenario: The hits by words take the free places
- **GIVEN** 10 files that hold each word, and 10 notes that are all below the lowest similarity
- **WHEN** an agent searches with a limit of 8
- **THEN** the search gives 8 hits by words

#### Scenario: A weak hit by words stays
- **GIVEN** a file that holds each word, with a note below the lowest similarity
- **WHEN** an agent searches for the words
- **THEN** the file is a hit

#### Scenario: A model with no value
- **GIVEN** a model with no lowest similarity, and 10 notes that hold no word of the text
- **WHEN** a person searches by meaning with a limit of 50
- **THEN** the search gives the 5 nearest notes

### Requirement: Each hit names its owner

Each hit SHALL give the name of the analysis or of the index root that owns it, from the read view that decided the hit. The name SHALL be `null` only for a hit of the own analysis of the session, because the view does not name it.

#### Scenario: A search of a project
- **GIVEN** the analysis `A` with the name `Relapse` and the index root `d1` with the name `Cohort` in project `P`, each with a file that matches
- **WHEN** a person searches `P`
- **THEN** the hit of `A` has the owner name `Relapse`, and the hit of `d1` has the owner name `Cohort`

#### Scenario: A file of the own analysis
- **WHEN** a session of analysis `A` gets a hit of `A`
- **THEN** the owner name of the hit is `null`

## MODIFIED Requirements

### Requirement: A search by meaning is the choice of the caller
The function SHALL rank by meaning only when the caller gives the embedding of the text and the lowest similarity of its model, and it SHALL make no embedding itself. Such a search SHALL give the hits by words first and `nextCursor` `null`, because its limit is a cut of a rank and not a page of a list.

#### Scenario: A search with an embedding
- **WHEN** the tool of the agent gives the text and its embedding
- **THEN** the hits by words come first, then the hits by meaning, and `nextCursor` is `null`

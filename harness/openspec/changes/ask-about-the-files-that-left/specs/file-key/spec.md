## REMOVED Requirements

### Requirement: The facts of a gone file go after 30 days

**Reason**: Each change of a file starts a look, thus the look can ask the host, and no job with a wait is necessary.
**Migration**: The host gives `findGoneKeys` to the runtime, and removes its job of `cleanGoneFiles`.

## ADDED Requirements

### Requirement: A look erases the facts of a gone file

When a key leaves the listed files of an index root, the statement that deletes or changes the row MUST keep the key for that index root, also below the folder of an analysis. A file that a cut listing does not name did not leave. A download row MUST keep its key in the same way until a look lists it. A kept key MUST hide no words. After its listing, each look MUST ask the host about the kept keys of its index root that no index root lists and that have words, a download row, or a left file. Each other kept key MUST go with no question. One question MUST hold at most 1,000 keys, and the look MUST ask about all of them.

For a key that the host calls gone, the words, also those of a step, the download row, the left files, and the kept key MUST go in one statement, unless an index root lists the key at that time. A region MUST stay. A key that the host does not call gone MUST stay kept, thus the next look asks again. A question that fails MUST end the questions of the look, MUST change nothing for the keys that got no answer, and MUST NOT fail the look. What an earlier question of the look erased stays erased. The kept keys MUST go with the row of their index root.

#### Scenario: A deleted file
- **GIVEN** a file with words and a download row
- **WHEN** it leaves the index root, and the host calls its key gone
- **THEN** the same look erases the words and the download row, and its regions stay

#### Scenario: A deleted file of a step
- **GIVEN** a stored output in the folder of an analysis, with words of its step
- **WHEN** it leaves the index root, and the host calls its key gone
- **THEN** the same look erases the words

#### Scenario: A file that moved to another index root
- **GIVEN** a file with words that left `src1` for `src2`
- **WHEN** the look at `src1` comes before the look at `src2`, and the host calls the key not gone
- **THEN** the words stay, and after the look at `src2` the next look at `src1` asks nothing

#### Scenario: A missing file that a person removes later
- **GIVEN** a file that left the index root, and a host that calls its key not gone
- **WHEN** the host calls the key gone at a later look with no change of a file
- **THEN** that look erases the words

#### Scenario: A host that does not answer
- **WHEN** the question fails
- **THEN** the look ends as it does with no question, no word changes, and the next look asks again

#### Scenario: A host that fails after the first question
- **GIVEN** more kept keys than one question holds, and a host that calls the keys of the first question gone and then fails
- **WHEN** a look runs
- **THEN** the words of the first keys go, the words of the others stay, and the next look asks about the others

#### Scenario: More keys than one question holds
- **GIVEN** 1,000 kept keys that the host does not call gone, and a gone key after them
- **WHEN** a look runs
- **THEN** it erases the words of the gone key

#### Scenario: A stored output that gets another key
- **GIVEN** a listed output with words on its key
- **WHEN** the host stores the output with another key, and the next look asks about the first one
- **THEN** the words of a gone key go

#### Scenario: What the earlier release left
- **GIVEN** words and a download row on a key that no index root lists
- **WHEN** the migration runs, and then the look at the index root that wrote them
- **THEN** the look asks about the key

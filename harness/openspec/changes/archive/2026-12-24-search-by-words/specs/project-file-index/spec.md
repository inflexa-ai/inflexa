## REMOVED Requirements

### Requirement: An exact match on the path and the column names comes first

**Reason**: A match of the whole text misses a file whose name holds the same words with other separators.
**Migration**: "A file matches when it holds each word" and "The best place of the words gives the order" replace it.

## ADDED Requirements

### Requirement: A file matches when it holds each word

The search MUST split the typed text into words at each ASCII character that is no letter and no digit, such as a space, `_`, `-`, `.`, and `/`, and at each change from a lower to an upper ASCII letter. It MUST split each searched text in the same way. A file or a dataset MUST match when each word is in its path, in a column name, or in its own note, with no regard to case. The words can be in different places.

#### Scenario: The separators of the name differ
- **GIVEN** the files `raw_counts.csv`, `rawCounts.csv`, and `counts/raw.tsv`
- **WHEN** a person searches for `raw counts`
- **THEN** the hits are the three files

#### Scenario: The words are in different places
- **GIVEN** a table `de.csv` with the column `padj` and a note that says `liver`
- **WHEN** a person searches for `liver padj`
- **THEN** the hit is `de.csv`

#### Scenario: One word is missing
- **WHEN** a person searches for two words, and a file holds only one of them
- **THEN** the file is not a hit by words

### Requirement: A word matches from the start of a word

A word MUST match from the start of a word, and a word of one letter, also as the last word of a quoted text, MUST match only a whole word. A text in double quotes MUST match only its words in their order with nothing between them, by the same split. A double quote with no partner MUST count as a separator.

#### Scenario: A word matches from its start
- **GIVEN** the files `counts.csv` and `discount.csv`
- **WHEN** a person searches for `count`
- **THEN** the hit is `counts.csv`

#### Scenario: A word of one letter
- **GIVEN** the files `vitamin_c.csv` and `cells.csv`
- **WHEN** a person searches for `c`
- **THEN** the hit is `vitamin_c.csv`

#### Scenario: Quoted text stays whole
- **GIVEN** the files `raw_counts.csv`, `rawCounts.csv`, `counts_raw.csv`, and `raw_x_counts.csv`
- **WHEN** a person searches for `"raw_counts"`
- **THEN** the hits are `raw_counts.csv` and `rawCounts.csv`

#### Scenario: A quote with no partner
- **GIVEN** the file `raw_counts.csv`
- **WHEN** a person searches for `"raw counts`
- **THEN** the hit is `raw_counts.csv`

### Requirement: A text with no word gives no hit by words

A typed text that holds only separators MUST give no hit by words. With no embedding, the page MUST be empty, with an empty `unread`, and the search MUST send no statement.

#### Scenario: Only separators
- **WHEN** a person searches for `---`
- **THEN** the page has no hit and no cursor, and the database receives no statement

### Requirement: A group is the hit of its note

A group MUST match on its name, its pattern, its read header, and its note, and a dimension on its name, on the column names of its places, and on its note. A file MUST NOT match through the note of its group. A hit of a file with no note of its own MUST give the words of its group.

#### Scenario: The word of a group note
- **GIVEN** a group of 3,000 files with a note that says `microarray`, and no file that says it
- **WHEN** a person searches for `microarray`
- **THEN** the one hit is the group

#### Scenario: A file of a group whose header nobody read
- **GIVEN** a profile with a group of 3,000 tables, and a header read of `raw/s1.csv` only, with the column `padj`
- **WHEN** an agent searches for `padj`
- **THEN** a hit gives the group with its pattern, its count, and `raw/s1.csv` as the file of the columns, and no other table of the group is a hit

#### Scenario: One plot of a described group
- **GIVEN** a step with 40 plots and one note on their group
- **WHEN** an agent searches for the name of one plot
- **THEN** the first hit is that plot, with the words of the note of the group

### Requirement: The best place of the words gives the order

The order of the hits by words MUST be: the whole typed text in the name with each separator as a space, each word in the name, then the hits that need the path, a column, and the note. Each word MUST count at its best place, and the weakest of these places MUST give the group of the hit. The name is the last part of a path. The hits by meaning MUST come after the hits by words, with no hit twice.

#### Scenario: The five groups
- **GIVEN** the files `raw_counts.csv`, `counts_raw.csv`, `raw/counts.csv`, a table with the column `raw_counts`, and a file with the note `raw counts`
- **WHEN** a person searches for `raw_counts`
- **THEN** the hits come in this order

#### Scenario: The weakest place counts
- **GIVEN** `liver.csv` with the note `counts`, and `x.csv` with the columns `liver` and `counts`
- **WHEN** a person searches for `liver counts`
- **THEN** `x.csv` comes before `liver.csv`

### Requirement: A search by meaning keeps places for the hits by meaning

A search with an embedding MUST keep half of its limit, without the fraction, for the hits by meaning. When fewer hits by meaning exist, the hits by words MUST take the free places, and the other way round. A file, a group, or a dimension that holds each word MUST NOT take a place of the hits by meaning. A search with no embedding MUST give only hits by words.

#### Scenario: Many weak hits by words
- **GIVEN** 30 files whose path holds `cell type`, and a table with a note that is near in meaning and holds no word of it
- **WHEN** an agent searches for `cell type` with a limit of 8
- **THEN** the first 7 hits are hits by words, and the last one is the table

#### Scenario: Many hits of the two kinds
- **GIVEN** 10 files that hold each word, and 10 files that only the meaning finds
- **WHEN** an agent searches with a limit of 8
- **THEN** 4 hits by words come first, then the 4 nearest hits by meaning, and none of these holds each word

### Requirement: A hit says which word is where

Each hit MUST give `why`, one entry for each word in the typed order, with `word`, `place`, `text`, `start`, and `length`. `place` MUST be `name`, `path`, `column`, or `note`, the best place of the word. `text` MUST be the name, the path, the real name of the first column of the header that holds the word, or the sentence of the note. `text.slice(start, start + length)` MUST be the part that the word matched.

#### Scenario: The part to mark
- **GIVEN** the file `rawCounts.csv`
- **WHEN** a person searches for `count`
- **THEN** `why` has the place `name`, the text `rawCounts.csv`, the start 3, and the length 5

#### Scenario: The column has a different case
- **GIVEN** a table with the column `TP53`
- **WHEN** a person searches for `tp53`
- **THEN** `why` has the place `column` and the text `TP53`

### Requirement: The reason of a hit is short, and a hit by meaning has none

A sentence of a note with more than 400 characters MUST be cut around the word. A hit by meaning MUST have an empty `why`.

#### Scenario: A long note
- **GIVEN** a note with one sentence of 2,000 characters and the word near its end
- **WHEN** a person searches for the word
- **THEN** the text has at most 400 characters, and the part to mark is in it

#### Scenario: A hit by meaning
- **WHEN** a search with an embedding gives a file that does not hold each word
- **THEN** the hit has an empty `why` and a score

### Requirement: A search takes at most 16 words

A search with more than 16 different words MUST give the error `too_many_words` with the limit, and MUST send no statement. A quoted text MUST count as one word. The same word two times MUST count one time.

#### Scenario: Seventeen words
- **WHEN** a person searches for 17 different words
- **THEN** the result is the error `too_many_words` with the limit 16

### Requirement: A hit gives the time of its file

A hit of a file or of a dataset MUST give `fileTime` in ISO 8601. For a file that the host listed, it MUST be the time of the last change that the host gave. For a file that the harness wrote, it MUST be the time of the first write. A hit of a group or of a dimension MUST give `null`.

#### Scenario: A file of a drive and an output
- **GIVEN** a file of a drive that changed on 2026-11-01, and an output that a step wrote on 2026-12-01
- **WHEN** a search finds both
- **THEN** the first hit has the time of 2026-11-01, and the second hit has the time of 2026-12-01

### Requirement: A hit gives the title of its own note

A hit of a file or of a dataset MUST give `title`, the title of its own note. It MUST be `null` when the file has no own note, when its note has no title, and when it only has the note of its group. A hit of a group or of a dimension MUST give `null`. The search MUST NOT match a word on a title.

#### Scenario: A file with a title
- **GIVEN** a file whose note has the title `Volcano, basaloid vs SCC`
- **WHEN** a search finds the file by its name
- **THEN** the hit has this title

#### Scenario: A file with only the note of its group
- **GIVEN** a file of a group with a note, and no note on the file
- **WHEN** a search finds the file by its name
- **THEN** the hit has the words of the note of the group, and its title is `null`

### Requirement: A page names the index roots that the search did not read

Each page MUST give `unread`: each index root of the view that the search did not read, with `indexRootId`, `name`, and `reason`. The reason MUST be one of:

- `not_indexed`: no listing ran, and the search holds no file of the index root
- `indexing`: the first index runs, and it saved no listing yet
- `failed`: the last index failed before it saved its listing

#### Scenario: An index that fails after its listing
- **GIVEN** an index root whose index saved its listing, and then failed
- **WHEN** a person searches
- **THEN** the index root is not in `unread`

#### Scenario: A failed index root with files of an earlier index
- **GIVEN** an index root with files, whose last index failed before its listing
- **WHEN** a person searches for one of the files
- **THEN** the page has the hit, and `unread` has the index root with `failed`

#### Scenario: A new index of an index root with files
- **GIVEN** an index root with files, whose next index runs
- **WHEN** a person searches
- **THEN** the index root is not in `unread`

### Requirement: The list of the index roots that were not read tells no secret

`unread` MUST NOT name an index root that the view does not hold, and MUST NOT give the error of a failed index.

#### Scenario: An index root that the person cannot read
- **GIVEN** an index root of the project that the view does not hold, and that no index read
- **WHEN** a person searches with zero hits
- **THEN** `unread` does not name it

### Requirement: The agent knows that a file can be in an index root that was not read

The tool of the agent MUST give the list of the index roots that the search did not read. It MUST say that a file that no hit shows can be in one of them.

#### Scenario: An agent searches while the first index runs
- **GIVEN** an index root of the view whose first index runs
- **WHEN** the agent searches for a file and gets no hit
- **THEN** the result names the index root and says that the file can be in it

## MODIFIED Requirements

### Requirement: A hit shows the facts of its row, never the embedded text

A file hit SHALL give the canonical path (`/{analysisId}/...` or `/project/{indexRootId}/...`), the type, the score, the reason of the match, the time of the file, the description cut to 400 characters, the run and the step, the size, the data type and the format, and the marker `fromAnalysis` for an item of another analysis. A pattern hit SHALL give its owner and its facts in place of a path. A hit SHALL NOT give the embedded text.

#### Scenario: An own hit has no marker

- **WHEN** the conversation agent of `A` gets a hit of an item of `A`
- **THEN** the hit has no `fromAnalysis`, and it has no embedded text

### Requirement: A search by name calls no model and has pages
A search with no embedding SHALL call no model. It SHALL give the matches by words, limited to the types that the caller names, in pages of 1 to 100 hits. `nextCursor` SHALL name the last match that the page read, and SHALL be `null` when no match is left. A limit that is no whole number SHALL lose its fraction.

#### Scenario: The pages hold each match one time
- **GIVEN** seven files that match, two of them with the same path in two analyses
- **WHEN** a host reads each page with a limit of 3 and the cursor of the page before
- **THEN** the pages hold the seven files in the order of one search with a limit of 100, and no file two times

#### Scenario: A last page that is exactly full
- **GIVEN** four files that match
- **WHEN** a host reads each page with a limit of 2
- **THEN** there are two pages, and `nextCursor` of the second is `null`

#### Scenario: A page after an unreadable match
- **GIVEN** matches of an analysis that the view does not name between two readable matches
- **WHEN** a host reads each page
- **THEN** the pages hold both readable matches, and no match of that analysis

#### Scenario: Only some types
- **WHEN** a person searches with the types `output` and `output-group`
- **THEN** each hit has one of the two types

#### Scenario: A bad cursor
- **WHEN** a host gives a cursor that no page gave and that does not decode
- **THEN** the search gives the error `invalid_cursor`, and sends no statement

### Requirement: A search by meaning is the choice of the caller
The function SHALL rank by meaning only when the caller gives the embedding of the text, and it SHALL make no embedding itself. Such a search SHALL give the hits by words first and `nextCursor` `null`, because its limit is a cut of a rank and not a page of a list.

#### Scenario: A search with an embedding
- **WHEN** the tool of the agent gives the text and its embedding
- **THEN** the hits by words come first, then the hits by meaning, and `nextCursor` is `null`

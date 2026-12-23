# Design

## Context

`fileSearchStatement` is one statement. `exact` matches the whole text on a column name or as a part of the path. `semantic` fills the limit by the cosine distance. A person searches with no embedding and in pages. The agent searches with an embedding and a limit of 8.

## Decisions

### 1. The split is one rule in two languages

The statement decides which files match, because only it sees each file. JavaScript finds the position to mark, only for the hits of a page. SQL changes each separator and each change of case to one space, makes the text lower, and puts a space before and after it. A word matches when the text holds a space and then the word. A word of one letter, also as the last word of a quoted text, needs a space after it. A quoted text is a word with more than one part: its parts must be next to each other. Thus one test decides each match, and `"raw_counts"` also finds `rawCounts.csv`.

The statement gives the place of each word, thus JavaScript only looks for the position in the text of that place. The rule names only ASCII characters, thus the locale of a database does not change it. A note can hold `(liver)` or `S01,S02`, thus each ASCII character that is no letter and no digit is a separator. A test compares the two over one list of names. The two can lower a letter of an unusual script in a different way. Then the statement can miss the match, or the word keeps its place and gets the length 0.

The warning of a note is a part of its text, but not the words `Watch out` that a hit puts before it. Else a search for `out` finds each note with a warning.

### 2. A cheap test before the split

The split costs more than a search for a part of a text, and it runs for each file. A word that starts a word of a text is also a part of that text. Thus the statement first looks for the lower word in the lower text, and it splits only the texts that hold it. For a quoted text, it looks for the longest part.

The change adds no index. The median times of a warm database on a developer machine (PostgreSQL 18, `shared_buffers` 128 MB, `work_mem` 4 MB):

| Files | Search | Before | After |
| --- | --- | --- | --- |
| 50,000 | no embedding | 0.06 to 0.13 s | 0.12 to 0.39 s |
| 50,000 | with an embedding | 0.07 to 0.13 s | 0.15 to 0.37 s |
| 500,000 | no embedding | 0.7 to 1.5 s | 1.2 to 4.5 s |
| 500,000 | with an embedding | 0.9 to 2.4 s | 1.4 to 4.0 s |

Half of the files have column names, and 1 of 100 files has 200 of them. One of 5 files has a note of about 160 characters and a vector of 1,536 values. The searches are: a common word, two words of a name, a column of half of the files, a rare and a common word of a note, a word of each file, no match, a quoted text, a wide table, and 8 and 16 words.

The time grows with the count of the files. The bound of the spec is 50,000 files. A word can be in the path, in a column, or in the note, and these are in two tables. Thus an index on one of them does not free the statement from the read of each file, and it costs a write for each file.

The planner has no numbers for a computed value, thus it guesses. With `vector_dims(..) = ..` or `array_position(..) IS NULL` in a `WHERE`, it expects 0.5% of the rows. It then compared each match with each note: 25 s for a common word, and 1.4 s for 16 words, at 50,000 files. The statement thus uses forms with a larger guess, and each of the measured searches takes a hash join.

### 3. The places give the order

Each word takes its best place: name, path, column, note. The weakest place of the words gives the group. The whole text in the name comes before the groups. Inside a group, the order is the distance when there is an embedding, and then the path. The cursor holds the group and the key.

### 4. A group is one hit

A file does not match through the note of its group. Else one word gives each of 3,000 files. The group matches with its own note.

### 5. The time of the last listing is a new column

The status of a profile does not say if its files are in the search. A profile saves the listing in its first step, and a later step can fail. The row then says `failed`, but the search holds each file.

DBOS records if the first step ended. That is not enough: `refreshIndexRootFacts` also saves a listing, with no workflow, and it leaves a failed row as `failed`. Thus `syncIndexRootItems`, which each writer of a listing calls, writes `listed_at`. It is the time when the listing began, because a listing can end after a newer index started and failed. A listing that stopped before its end is not complete, thus it writes no time.

The rule for a row:

| Status | Not read when |
| --- | --- |
| `completed` | never |
| `pending`, `running` | it has no `listed_at` and no item |
| `failed` | `listed_at` is null or older than `started_at`, or `started_at` is null |

An index root with no row is `not_indexed`. A row from before the migration has no `listed_at`: a failed one shows as `failed` until its next listing.

The read is a second statement for each page, before the search. An index that saves its files between the two then gives a reason too many, and not a missing file with no reason. The read takes only the index roots of the view.

### 6. Half of the places of a search by meaning are for the hits by meaning

A set of 22 searches over a project of 257 files measures the rank of the expected file before and after, with the real tool, a real database, and real embeddings. The evals of the repo give canned search results, thus they cannot show a change of the search. The ranks come from `bge-small-en-v1.5`, not from the model of a host.

With no kept place, `cell type` lost its file: the names of 30 files hold the two words, and they took the 8 places. The rank went from 1 to none. Thus a search with an embedding keeps half of its limit for the hits by meaning. Half is no value that the ranks of one model gave, thus it holds for the model of each host.

With the kept places, 20 of the 22 searches have their file in the first 8 hits, and 18 before this change. No search lost its file. The file of `cell type` moves from the place 1 to 5. With a limit of 50, three files that only the meaning finds are lower, because 25 hits by words come first.

A hit that holds each word takes no kept place, also past the limit of the hits by words. Else the kept places go to the same weak hits, and a hit that holds each word would have an empty `why`.

## Risks

- A text inside a word is no match now: `count` does not find `discount.csv`. The rule wants it.
- An agent that gives a part of a path gets each file that holds the words of the part. The whole text in the name comes first, but a whole path has no group of its own.
- `strpos` over each path, column, and note grows with the files. The bound of the spec stays 50,000 files, and the search logs a larger one.

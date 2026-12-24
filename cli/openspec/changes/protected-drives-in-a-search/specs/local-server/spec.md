## MODIFIED Requirements

### Requirement: The server searches the files of a project

`GET /api/v1/projects/:projectId/files/search` takes the id or the name of a project, as the other routes of a project. It MUST search the files that the local person can read in the project: the files of its analyses and of its Local files. It MUST use `searchReadableFiles` of the harness with the scope of the project. The query values are:

- `q`: the text, 1 to 500 characters after the trim.
- `by`: `words`, required.
- `limit`: 50 when it is absent or is no whole number. A value outside 1 to 50 MUST give the nearest limit.
- `cursor`: the `nextCursor` of the page before.

The answer MUST be `{hits, unread, namesOnly, nextCursor}`. `unread` MUST hold each index root of the project whose files the search did not have, with the reason `not_indexed`, `indexing`, or `failed`, also when there is no hit. `namesOnly` MUST hold the id and the name of each index root that the search read by name and path only. The local app protects no index root, thus the list is empty.

The server MUST make no model call.

#### Scenario: A search by words

- **GIVEN** an output `counts.csv` of an analysis of the project
- **WHEN** a client searches for `counts` with `by=words`
- **THEN** the hit has the owner with the name of the analysis, the entry, and a `why` that marks the word

#### Scenario: The next page

- **GIVEN** more matches by words than `limit`
- **WHEN** a client sends `nextCursor` as `cursor`
- **THEN** the answer gives the matches after the first page

#### Scenario: An index root that was not indexed

- **GIVEN** a project whose Local files have no index
- **WHEN** a client searches and nothing matches
- **THEN** `hits` is empty, and `unread` names the index root with the reason `not_indexed`

#### Scenario: An index root that was read by name only

- **GIVEN** a search that names an index root in `namesOnly`
- **WHEN** a client searches
- **THEN** the answer has the id and the name of the index root in `namesOnly`

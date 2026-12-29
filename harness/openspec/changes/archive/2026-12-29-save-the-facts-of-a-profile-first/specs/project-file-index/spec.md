## ADDED Requirements

### Requirement: A group with no words is open with the file of its header

A group of an index root that no agent described speaks only through the header of one file. A search SHALL give such a group, and a read of a stored profile SHALL show its header, only when its open index root lists that file and no protected index root of the view lists its key. This SHALL hold beside the rule of the files of the group. The facts SHALL give such a group only the header of a file whose row names the group.

#### Scenario: A file of a lost group is in a protected drive too

- **GIVEN** an open index root whose described group matches no file now, and whose file `a.csv` keeps that group and is in a protected index root of the view too
- **WHEN** the facts put `a.csv` into a new group, and an agent searches for a column of `a.csv` or reads the profile
- **THEN** the search gives no group, and the profile gives the item with no header

#### Scenario: A new file takes the path of a header

- **GIVEN** the facts of an open index root with a new group whose header is the one of `a.csv`
- **WHEN** `a.csv` moves into a protected index root of the view, another file takes its path, and an agent searches for a column of the old `a.csv`
- **THEN** the search gives no group

#### Scenario: A new group in an open index root

- **GIVEN** an open index root with new tables of one pattern, and no profile
- **WHEN** the facts are saved, and an agent searches for a column of the tables
- **THEN** the search gives the group

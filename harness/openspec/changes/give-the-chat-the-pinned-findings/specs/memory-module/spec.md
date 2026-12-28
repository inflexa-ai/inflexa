## ADDED Requirements

### Requirement: The memory gives findings by their ids

`readView("findings")` MUST take at most 200 pairs of an analysis and a finding, and MUST give each finding that the evidence view of its analysis shows: a confirmed one, and each side of a dispute. It MUST keep the order of the pairs. The read MUST be one query for each count of pairs, and MUST NOT load the whole log of an analysis. The caller checks the rights first.

#### Scenario: A finding with too many links

- **WHEN** the asked findings need more than 2,000 entries, or more than 2,000 links that can change a state
- **THEN** the view gives the error `finding_neighborhoods_too_large`, and no part of the findings, because a cut gives a wrong state

#### Scenario: Findings of two analyses

- **WHEN** a host asks for one finding of each of two analyses
- **THEN** the view holds both, in the order of the ask, each with its analysis

#### Scenario: A replaced finding

- **WHEN** a later finding replaced an asked one
- **THEN** the view holds no entry for the asked one

#### Scenario: A pair that names no finding of its analysis

- **WHEN** a pair has an unknown id, or the id of a finding of another analysis
- **THEN** the view holds no entry for this pair

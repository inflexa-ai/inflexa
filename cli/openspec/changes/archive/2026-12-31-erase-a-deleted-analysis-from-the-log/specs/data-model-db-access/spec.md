## MODIFIED Requirements

### Requirement: Bulk helpers for the prune

`listAnchorHomes(anchorIds)` MUST give the recorded path and the analyses of each anchor in one statement. `deletePrunedAnchors(anchors)` MUST delete each anchor that still has its path and holds no analysis, in one statement. The prune MUST delete each analysis with `deleteAnalysis` before it. The system MUST NOT give a delete of all analyses of an anchor, because an anchor can hold an analysis that the prune did not read. The system MUST NOT keep a count query for each project or for each anchor. The paged project read gives the count of each project in its own statement.

#### Scenario: A prune deletes the analyses of a dead anchor

- **GIVEN** a dead anchor that homes two analyses
- **WHEN** the prune deletes the two analyses, and then `deletePrunedAnchors` runs with the anchor
- **THEN** the analyses and the anchor are gone, and no source and no item changes

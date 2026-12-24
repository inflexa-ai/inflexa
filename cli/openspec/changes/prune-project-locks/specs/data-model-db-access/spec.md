# Spec Delta

## MODIFIED Requirements

### Requirement: Bulk helpers for the prune

`listAnchorHomes(anchorIds)` MUST give the recorded path and the analyses of each anchor in one statement. `deletePrunedAnchors(analysisIds, anchors)` MUST delete the analyses by their ids, and then each anchor that still has its path and holds no analysis, in one transaction with a fixed count of statements. The system MUST NOT give a delete of all analyses of an anchor, because an anchor can hold an analysis that the prune did not read. The system MUST NOT keep a count query for each project or for each anchor. The paged project read gives the count of each project in its own statement.

#### Scenario: A prune deletes the analyses of a dead anchor

- **GIVEN** a dead anchor that homes two analyses
- **WHEN** `deletePrunedAnchors` runs with both ids and the anchor
- **THEN** the analyses and the anchor are gone, and no source and no item changes

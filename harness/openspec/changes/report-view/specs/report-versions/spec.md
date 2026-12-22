## ADDED Requirements

### Requirement: A version keeps its view
A record MUST save the report view beside the document, the snapshot, and the anchor, in the same write. A replace MUST replace the view too. A read of a version without its view MUST NOT load the view. The store MUST give the view of a version through its own read, and `null` for a version that a record from before this change made.

#### Scenario: The view round-trips
- **WHEN** a caller records a version with a view and reads the view back
- **THEN** the two views are equal

#### Scenario: A replace takes the new view
- **WHEN** a caller records again on the same thread
- **THEN** the read gives the view of the second record

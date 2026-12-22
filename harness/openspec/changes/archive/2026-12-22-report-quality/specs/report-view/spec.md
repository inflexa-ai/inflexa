## MODIFIED Requirements

### Requirement: A host reads the view
The runtime MUST give the view of the draft of a thread, and the view of the recorded version of a thread. A preview MUST save its view on the session state with the hash of its draft. A record of a draft that no preview showed MUST save the view in the same way. A save MUST NOT replace the view when the draft changed after the call loaded it. The draft read MUST give that saved view, and it MUST state whether the draft is still the same. Thus a reload during an edit shows the last finished report. A draft with no saved view MUST give a view that is built from the draft when the draft finishes, and no view otherwise. A finished draft whose view does not build MUST refuse as unavailable, thus a host does not say that no finished draft exists. The log MUST name the outcome and each block that caused it. A version MUST give its saved view. A version with no saved view MUST give a view that is built from its own document and snapshot. A thread of a different analysis and an archived thread MUST read as absent. Each read MUST be one query that names the analysis and a thread that is not archived. A read MUST write nothing, and it MUST start no session.

#### Scenario: A recorded report shows after its source changed
- **GIVEN** a recorded version whose table file changed after the record
- **WHEN** a host reads the view of the version
- **THEN** the view holds the rows of the time of the record

#### Scenario: A reload during an edit
- **GIVEN** a draft that a preview showed, and an edit after that preview
- **WHEN** a host reads the view of the draft
- **THEN** it gets the view of the preview, and the read states that the draft changed

#### Scenario: A record after an edit of prose
- **GIVEN** a draft that a preview showed, an edit of its prose, and a record with no new preview
- **WHEN** a host reads the view of the draft
- **THEN** it gets the view of the recorded draft

#### Scenario: A slow preview
- **GIVEN** a preview that runs while an edit and a second preview land
- **WHEN** the first preview saves its view
- **THEN** the save changes nothing, and the preview returns `save-failed`

#### Scenario: A draft that never finished
- **WHEN** a host reads the view of a draft with an empty section and no preview
- **THEN** the result holds no view

#### Scenario: A finished draft that cannot show
- **GIVEN** a finished draft with no saved view, and one block whose reference does not resolve
- **WHEN** a host reads the view of the draft
- **THEN** the read refuses with a sentence for the person, and the log names the block

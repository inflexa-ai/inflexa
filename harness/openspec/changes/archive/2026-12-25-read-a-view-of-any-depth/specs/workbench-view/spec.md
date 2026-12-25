## MODIFIED Requirements

### Requirement: A view never refuses a message

A view MUST NOT refuse a message, whatever its size and its depth are. The reader MUST read a view only up to 65,536 characters of JSON, and it MUST find a longer one without a write of its JSON. When the reader cannot read the open tab, the reference MUST stay with a note in `cut`. A reference whose `screen` is absent or fails the schema MUST be ignored as a whole, because the reference then tells nothing.

#### Scenario: The view of a newer app

- **WHEN** a message comes with a view of a version that the host does not know
- **THEN** the turn starts, and the note says that the server cannot read the open tab

#### Scenario: Two views in one message

- **WHEN** the first view of a message has no screen, and a second view is correct
- **THEN** the turn starts with no view

#### Scenario: A very deep view

- **WHEN** a message comes with a view whose open tab has more levels than the call stack of the host can hold
- **THEN** the turn starts, and the note says that the server cannot read the open tab

#### Scenario: A view at the limit

- **WHEN** a view has 65,536 characters of JSON
- **THEN** the reader reads its open tab, and with one more character it does not

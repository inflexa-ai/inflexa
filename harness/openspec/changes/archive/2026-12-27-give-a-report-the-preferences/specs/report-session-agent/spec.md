## ADDED Requirements

### Requirement: A report turn gets the preferences of the person

When the view of a `report` thread holds no valid `memory-card`, the turn assembly MUST add one with the newest 20 active preferences of the person, in the organization of the session. The card MUST hold no entry of the analysis memory. The preferences MUST NOT be a part of the seed. The card MUST be under the organization check of a conversation card (see the memory-module capability).

#### Scenario: A preference of a chat reaches a report

- **GIVEN** a person stated a preference in a chat
- **WHEN** the same person runs the first turn of a report in the same organization
- **THEN** the turn adds one card with this preference, and the next turn adds none

#### Scenario: A person with no preference

- **WHEN** a person has no active preference, or the session has no organization
- **THEN** the turn adds no card

#### Scenario: Another organization or another person

- **WHEN** a report turn runs for another person, or in another organization
- **THEN** the turn holds no preference of the first person or of the first organization

### Requirement: The report agent uses the preferences, and names the limit of the reference list

The prompt MUST tell the agent to apply each preference that touches a report, and that the brief and a request of the session win over a preference. The prompt MUST state that the reference list has one form, and that the agent tells the user this limit when a preference names another citation style.

#### Scenario: A citation style that the report cannot print

- **GIVEN** a preference for a citation style
- **WHEN** the person asks for this style in a report
- **THEN** the agent says that the reference list has one form

## MODIFIED Requirements

### Requirement: The report turn reads the copied narrative, never the live memory

The turn assembly of a `report` thread MUST NOT add an entry of the analysis memory. The seed message in the child transcript carries the copy at the anchor, and that copy is the narrative record of the session. A live render sees state past the anchor, and that breaks the knowledge cap.

The assembly MUST read the thread type from the row that the turn preparation already loads. A `conversation` thread keeps the working-memory record (see the chat-turn capability).

#### Scenario: A report turn carries no live render

- **WHEN** a turn runs on a `report` thread
- **THEN** the turn adds no entry of the analysis memory, and the seed message stays the one narrative source

#### Scenario: A conversation turn keeps the live render

- **GIVEN** a `conversation` thread whose window holds no working-memory record
- **WHEN** a turn runs on that thread
- **THEN** the turn adds a working-memory record after the user message

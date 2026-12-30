## ADDED Requirements

### Requirement: The chat API carries the view contract of the harness

The local chat API MUST use the view contract of the harness for message references and card parts. The API version stays the same.

#### Scenario: A message describes compared views

- **GIVEN** a client sends a view reference with a second side and matched columns
- **WHEN** the server accepts the message at `POST {T}/chat`
- **THEN** the turn gets the comparison, the Kaplan–Meier roles `event`, `eventIs`, and `subject`, and the `chosen` roles, including an explicit null column

#### Scenario: A card opens a second file view

- **GIVEN** the harness emits a card with a `beside` view
- **WHEN** a client reads `GET {T}/stream`
- **THEN** the card frame carries the second view and its link setting

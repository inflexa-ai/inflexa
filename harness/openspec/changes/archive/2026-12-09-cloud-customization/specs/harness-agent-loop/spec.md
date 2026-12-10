# Spec Delta

## ADDED Requirements

### Requirement: The loop continues a reply at the output limit one time

When a series of requests ends on a reply with the finish reason `length`, the loop MUST send one more request. Before the request, each call of the cut reply MUST get a not-run result. The request MUST append a harness message that asks the model to continue the reply and to keep its reasoning short. The request MUST count against the request cap of the run.

When the reply of that request also ends with the finish reason `length`, the run MUST end with the finish reason `length`. A reply at the limit after a later request of the continued series gets a new continuation. The loop MUST NOT continue a reply when the run has no request left, or when the caller aborted the run.

#### Scenario: A reply that spent its output on reasoning continues

- **GIVEN** a model whose first reply holds only reasoning and ends with the finish reason `length`
- **WHEN** the next reply gives text and stops
- **THEN** the run ends with the finish reason `stop`, and the second request ends with the continuation message

#### Scenario: A second stop at the limit ends the run

- **GIVEN** a model whose first two replies end with the finish reason `length`
- **WHEN** the run ends
- **THEN** the finish reason is `length`, and the model got two requests

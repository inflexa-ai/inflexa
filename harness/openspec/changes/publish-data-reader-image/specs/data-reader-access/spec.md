## ADDED Requirements

### Requirement: The same image runs as a function

The image SHALL answer the calls of a function URL of AWS Lambda as the service answers the same requests over HTTP.

#### Scenario: A call of a function
- **WHEN** the image runs as a function, and a function URL gets a `POST /read` with no grant
- **THEN** the answer is 400 `bad_request`, as from the service

#### Scenario: A read through a function
- **WHEN** the function streams its answers, and a function URL gets a read with a valid grant
- **THEN** the answer has the status, the headers, and the bytes that the service gives

#### Scenario: Another place than Lambda
- **WHEN** the image starts as a service
- **THEN** nothing starts the adapter

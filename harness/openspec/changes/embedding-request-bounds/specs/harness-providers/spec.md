## ADDED Requirements

### Requirement: The request of an embedding has bounds

The provider of `createEmbeddingProvider` SHALL send the texts and the token to the configured endpoint only. It SHALL NOT obey a redirect: an answer with a redirect status is a failure of the call. It SHALL read at most 32 MiB of one answer, and SHALL stop the read of a larger one. Each of these failures SHALL be a `provider` error that is not retryable.

#### Scenario: The endpoint redirects

- **WHEN** the endpoint answers with a redirect status, for example 302 or 307, and a location
- **THEN** the result is a `provider` error that is not retryable, and its message names the status
- **AND** the provider sends no request to the location

#### Scenario: An answer that is too large

- **WHEN** the endpoint sends more than 32 MiB after the decompression, also with an error status such as 401 or 429
- **THEN** the provider stops the read, and the result is a `provider` error that is not retryable

### Requirement: A caller can stop an embedding

`EmbeddingProvider.embed` SHALL take an optional abort signal. An abort SHALL end the request and SHALL stop each retry, and the result SHALL be a `provider` error that is not retryable.

#### Scenario: The caller stops its wait

- **GIVEN** an endpoint that does not answer
- **WHEN** the caller aborts the signal
- **THEN** the request ends, the result is an error, and the provider sends no other request

### Requirement: An embedding gives one vector of the declared width for each text

`embed` SHALL give one vector for each text, and each vector SHALL be a list of `dimensions` finite numbers. Each other answer SHALL be a `provider` error that is not retryable. When all vectors have one other width, the error SHALL carry it as `vectorWidth`. Thus a host can measure the width of a model that it does not know.

#### Scenario: A vector of another width

- **GIVEN** a provider that declares 1 as its `dimensions`
- **WHEN** the endpoint gives a vector of 2 numbers
- **THEN** the result is a `provider` error with the `vectorWidth` 2

#### Scenario: A vector for each text

- **WHEN** the endpoint gives no vector for a text, a vector too many, two vectors for one text, or a value that is not a list of numbers
- **THEN** the result is a `provider` error, and it has no `vectorWidth`

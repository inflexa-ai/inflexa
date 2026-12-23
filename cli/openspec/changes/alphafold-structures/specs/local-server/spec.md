# local-server Specification

## ADDED Requirements

### Requirement: The server gives a model of AlphaFold DB

`GET /api/v1/structures/alphafold/:name` MUST give the model file `name` of AlphaFold DB, for example `AF-P38398-F1-model_v6.pdb`. The page of the licensed app connects to its own server only, thus the server fetches the model for the page.

- The server MUST send the request to `https://alphafold.ebi.ac.uk/files/<name>` only, and it MUST NOT accept a redirect.
- The server MUST admit only a name that the grammar of structure sources of the harness admits, with at most 64 characters. For each other name, it MUST send no request.
- The request MUST carry no credential, no cookie, and no header of the client.
- The server MUST stop the read of a model of more than 16 MiB, counted after the decompression. It MUST end the request after 30 s, and when the client closes the connection.
- The server MUST read at most 4 models at one time. A further request waits, and its wait counts in the 30 s. At most 64 requests wait.
- The response MUST have the `Content-Type` of the structure format, `X-Content-Type-Options: nosniff`, and `Cache-Control: no-store`.

The route needs no runtime and no analysis.

#### Scenario: A model

- **WHEN** a client requests `/api/v1/structures/alphafold/AF-P38398-F1-model_v6.pdb`, and AlphaFold DB has this file
- **THEN** the response is 200 with the text of the file and `Content-Type: text/x-pdb; charset=utf-8`

#### Scenario: A name that is no model file

- **WHEN** the name is a URL, a path, a file of a different kind, or longer than 64 characters
- **THEN** the response is 400 `validation_error`, and the server sends no request

#### Scenario: A version that AlphaFold DB does not have

- **WHEN** AlphaFold DB answers with 404
- **THEN** the response is 404 `not_found`

#### Scenario: A model that is too large

- **WHEN** the model has more than 16 MiB
- **THEN** the response is 413 `body_too_large`, and the server cancels the rest of the read

#### Scenario: AlphaFold DB does not give the model

- **WHEN** AlphaFold DB answers with a different error status or a redirect, or the connection fails, or 30 s pass
- **THEN** the response is 503 `unavailable`

#### Scenario: Many models at one time

- **WHEN** a page requests more than 4 models at one time
- **THEN** the server reads 4 of them, and each other request waits for a place

#### Scenario: Too many requests wait

- **WHEN** 64 requests wait for a place, and one more request comes
- **THEN** the response is 503 `unavailable`, and the server sends no request for it

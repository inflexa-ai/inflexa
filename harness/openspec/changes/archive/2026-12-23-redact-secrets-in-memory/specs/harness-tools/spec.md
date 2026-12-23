## MODIFIED Requirements

### Requirement: Input sanitization redacts secrets without corrupting biological sequences

`redactSecrets` SHALL redact structured, prefixed secret formats (`AKIA…`, `sk-ant-…`, `sk-…`, `gh[psoru]_…`, `eyJ…` JWTs, `Bearer …`, database connection URIs, also with the `rediss` and `amqps` schemes and with a driver such as `mongodb+srv` or `postgresql+psycopg2`). It SHALL NOT use the 40-character generic pattern or a loose `key:value` pattern, because those false-positive on nucleotide and protein sequences. A word after `Bearer` SHALL count as a token only when it has a digit and at least 8 characters, or at least 20 characters.

#### Scenario: A prefixed API key is redacted

- **GIVEN** user input containing an `sk-ant-` API key
- **WHEN** `redactSecrets` runs
- **THEN** the key is replaced with a redaction marker

#### Scenario: A 40-character DNA sequence is not redacted

- **GIVEN** user input containing a 40-nucleotide `ACGT…` string
- **WHEN** `redactSecrets` runs
- **THEN** the sequence passes through unchanged

#### Scenario: A connection string with a driver is redacted

- **GIVEN** user input containing `mongodb+srv://user:pass@host/db`
- **WHEN** `redactSecrets` runs
- **THEN** the connection string is replaced with a redaction marker

#### Scenario: A bearer of a mutation is not redacted

- **GIVEN** user input that says `a bearer of the BRCA1 mutation`
- **WHEN** `redactSecrets` runs
- **THEN** the text passes through unchanged

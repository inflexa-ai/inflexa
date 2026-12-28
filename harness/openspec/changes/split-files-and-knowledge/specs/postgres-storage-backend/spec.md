## ADDED Requirements

### Requirement: The application pool compiles no statement

Each connection of `createPool` SHALL have `jit = off`, beside each option of the variable `PGOPTIONS`. A value of that variable SHALL win. The statements of the harness are short pages. With no statistics, for example directly after a mass write, their estimated cost is above the limit of the compiler, and the compile takes longer than the statement.

#### Scenario: A connection of the pool

- **WHEN** a caller of `createPool` reads the setting `jit`
- **THEN** it is `off`

#### Scenario: The environment gives options

- **GIVEN** `PGOPTIONS` with the value `-c work_mem=7MB`
- **WHEN** a pool opens a connection
- **THEN** the connection has that `work_mem`, and `jit` is `off`

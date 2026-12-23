# Spec Delta

## MODIFIED Requirements

### Requirement: One file does not stop the others

A read SHALL end after 20 seconds, and its process SHALL have a limit of 1 GiB of memory, or 3 GiB for a file that is named as an R file. When a decoder crashes, does not end, or takes too much memory, only its own read SHALL fail. A read SHALL end when its client goes away.

#### Scenario: Four hostile files and one good one
- **WHEN** one file crashes the decoder, one never ends, one asks for 4 GiB, and one has a loop in its index, while a good file is read
- **THEN** the good read succeeds, and each hostile read gives `unsupported` or `too-large`

#### Scenario: The person closes the view
- **WHEN** a client ends its request during a read
- **THEN** the process of the read ends, and no more ranges are fetched

## ADDED Requirements

### Requirement: The reads fit the machine

The reader SHALL run at most 8 reads at the same time, and only as many as the memory of its machine or of its container holds, with the limit of each read. A read that finds no room SHALL wait in the order of its arrival, and SHALL end no other read. After 5 seconds the reader SHALL answer 503 `busy`. A read that this machine can never hold SHALL give `too-large` at once.

#### Scenario: A read of R on a busy machine
- **WHEN** a machine has room for four small reads, three of them run, and a read of an R file arrives
- **THEN** the read of R waits, the three reads end as usual, and then the read of R starts

#### Scenario: Small reads do not pass a waiting read
- **WHEN** a read of R waits for room, and more small reads arrive
- **THEN** they start after the read of R

#### Scenario: A machine that is too small for R
- **WHEN** the machine has 2 GiB, and a client reads an R file
- **THEN** the answer is `too-large`, and H5AD files still open

### Requirement: The name and the content agree

The memory of a read SHALL come from the name of the file in the grant, before the reader sees a byte. When the content is of R and the name is not, or the name is of R and the content is not, the answer SHALL be `unsupported`.

#### Scenario: An R file with the name of an H5AD file
- **WHEN** a file with the name `study.h5ad` has the content of an RDS file
- **THEN** the answer is `unsupported`, and the read had no more than 1 GiB

## MODIFIED Requirements

### Requirement: The profiler sandbox has a fixed size

The body MUST acquire the lease of the profile only when a header readout needs a sandbox, that is, when an unwrapped readout target is an HDF5-family container (HDF5, h5ad, loom) or a PDF. A profile workflow that started before this requirement MUST replay the acquire and the readouts of its first run. Then the body MUST acquire the lease before the readouts. The size of the request MUST be `DATA_PROFILE_RESOURCES`, `{ cpu: 2, memoryGb: 4 }`, and it MUST NOT depend on the input bytes. The profiler reads headers and container footers, and it inspects one example file for each group. It never reads a whole file, thus a size from the input bytes asked for memory that the profile does not use.

When no readout needs a sandbox, the body MUST NOT acquire a lease, and the profiler agent MUST start with no sandbox. The agent acquires the lease with `acquire_sandbox` when it needs a command that the host tools cannot do. The lease key is the id of the profile workflow, thus the body and the agent use one lease. The first message of the agent MUST say whether a sandbox is held, and its size when one is held. The body MUST release the lease at the end of the profile, also after a failure.

The header readouts run in the body, not in a step. A recovery of the profile workflow after a stop during or after its readouts MUST NOT run the Parquet readout in the host again, and the header of the Parquet file then carries the reason `readout skipped after a restart: acquire a sandbox to read this file`. A step MUST record the result of the readouts, thus a recovery after their end gives the agent the same first message.

#### Scenario: A profile of host-readable inputs leases no sandbox

- **GIVEN** a staged tree of a CSV table, a text file, a VCF file, a BAM file, and a Parquet file
- **WHEN** the body profiles the tree
- **THEN** the body acquires no lease
- **AND** the header of each of these files carries the fields that the host read
- **AND** the first message of the profiler says that no sandbox is held

#### Scenario: A profile with an HDF5 input leases one sandbox

- **GIVEN** a staged tree that holds an h5ad file and a CSV table
- **WHEN** the body profiles the tree
- **THEN** the body acquires one lease of `{ cpu: 2, memoryGb: 4 }` before the header readouts
- **AND** the readout of the h5ad file runs in the sandbox of that lease
- **AND** the first message of the profiler names the size of the lease

#### Scenario: A profile with a PDF input leases one sandbox

- **GIVEN** a staged tree that holds a PDF file
- **WHEN** the body profiles the tree
- **THEN** the body acquires one lease of `{ cpu: 2, memoryGb: 4 }`, and the readout of the file runs in the sandbox of that lease

#### Scenario: The replay of a profile that started before the change

- **GIVEN** a profile workflow that started before this requirement, with a DOCX input and no other container input
- **WHEN** the workflow replays
- **THEN** the body acquires the lease before the readouts, and the DOCX readout runs in the sandbox, as in its first run

#### Scenario: A recovery skips the Parquet readout in the host

- **GIVEN** a profile workflow with a Parquet input and a CSV table that stopped after it reached its header readouts
- **WHEN** the workflow recovers
- **THEN** the body does not read the Parquet file in the host, and its header carries the reason `readout skipped after a restart: acquire a sandbox to read this file`
- **AND** the header of the CSV table carries the fields that the host read

#### Scenario: A recovery after the readouts keeps the first message

- **GIVEN** a profile workflow with a Parquet input that stopped after its header readouts ended
- **WHEN** the workflow recovers
- **THEN** the first message of the profiler is the same as in the first run, with the Parquet header that the first run read

#### Scenario: A large input does not raise the size

- **WHEN** the staged tree holds a 100 GB BAM file and an HDF5 file
- **THEN** the body acquires `{ cpu: 2, memoryGb: 4 }`

#### Scenario: The profiler agent uses the lease of the body

- **GIVEN** a profile body that acquired its lease with the fixed size for an HDF5 readout
- **WHEN** the profiler agent calls `execute_command`
- **THEN** the command runs on the machine of that lease, and the agent did not call `acquire_sandbox`

#### Scenario: The profiler agent acquires a sandbox for a command

- **GIVEN** a profile body that acquired no lease
- **WHEN** the profiler agent calls `execute_command`
- **THEN** the call gives an error that tells the agent to call `acquire_sandbox`
- **AND** after `acquire_sandbox`, the command runs on the lease of the profile

#### Scenario: A failed profile releases its lease

- **WHEN** the profile reaches `failed` after the body acquired its lease
- **THEN** the body releases the lease, and the machine goes away

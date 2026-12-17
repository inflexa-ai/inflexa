# Spec Delta

## MODIFIED Requirements

### Requirement: A script runs in an isolated VM with a deadline and a heap limit

A script MUST run in a QuickJS VM in a child process of the host, with no files, no network, no timers, and no modules. Its only capabilities are the calls of its script tools and of `describe`, thus a file tool is its only way to a file. One script MUST end at 180 seconds. The heap of the VM MUST stop at 256 MiB. Under Node, the process of the VM MUST have a V8 heap limit that holds under a host that sets a heap flag (`host-memory-bounds`). The process MUST hold a script slot of the process while it runs, and the slot MUST be free when the host cancels the script. A script past the heap of its VM MUST fail alone: its failure MUST count as an exhausted heap, its script slot MUST be free, and the next script MUST run. A cancel of the `run_script` call MUST reach the signal of each nested call.

#### Scenario: A script past its deadline

- **WHEN** a script runs for more than 180 seconds
- **THEN** the script ends, and the result is `ok: false` with an error of the kind `timeout`

#### Scenario: A script past the heap of its VM

- **WHEN** a script allocates more than 256 MiB in its VM
- **THEN** the script fails with an error that names an exhausted heap
- **AND** the host continues, the script slot is free, and the next script gives its result

#### Scenario: A cancel of a script that runs

- **GIVEN** a script that runs
- **WHEN** the host cancels the `run_script` call
- **THEN** the script slot is free, and the next script gives its result

#### Scenario: A script waits for a slot

- **GIVEN** scripts that hold each script slot of the process
- **WHEN** a turn calls `run_script`
- **THEN** the script starts when a slot is free, and its result is the result of the script

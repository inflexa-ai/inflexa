## MODIFIED Requirements

### Requirement: A summary is read where the host keeps it

Each reader of the summary of a step MUST read it through the port of the host, because the folder of a step can leave the disk after its run. When a read of the run fails with `HostOutage` or `CredentialRefused` as its cause, the run MUST wait in place and read again until the host answers, by the rule of the `work-pause` capability. A read that fails for another reason MUST put its reason into the log, and it MUST fail the durable step of the reader, which runs again with a limit. For a failed fetch (`fetch_failed`), the retries MUST last about 3.5 minutes, because the network can repair itself. For each other failure, for example a path outside its folder, the step MUST have 3 attempts.

#### Scenario: A retry whose reused step left the disk

- **GIVEN** a retry run that reuses `s1` from `r-1`, and the folder of `s1` only in the storage of the host
- **WHEN** a step that depends on `s1` starts
- **THEN** its seed holds the summary of `s1`

#### Scenario: A storage that does not answer at first

- **GIVEN** a host whose first read of a summary fails, and whose second read answers
- **WHEN** a step that depends on that summary starts
- **THEN** its seed holds the summary

#### Scenario: A storage that does not answer at the end of the steps

- **GIVEN** a run whose steps completed, and a host that reports an outage of its storage for more reads than a durable step repeats
- **WHEN** the storage answers again
- **THEN** the run was `running` in that time, and it completes with no error

#### Scenario: A failed fetch that the host does not explain

- **GIVEN** a run whose steps completed, and a storage whose fetch fails for some seconds with no failure of the host as the cause
- **WHEN** the storage answers again in the 3.5 minutes of the retries
- **THEN** the run completes with no error

#### Scenario: A read that time does not repair

- **GIVEN** a run whose steps completed, and a read of a summary that fails with an error that is not a failed fetch
- **WHEN** the durable step used its 3 attempts
- **THEN** the run ends with an error, with no wait, and the log names the reason

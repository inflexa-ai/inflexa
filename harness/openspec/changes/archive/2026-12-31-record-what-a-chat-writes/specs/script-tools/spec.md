# Spec Delta

## ADDED Requirements

### Requirement: A script waits for the file writes that it started

A script MUST NOT have a result before each call of a tool that writes files, which the script started, has ended. A derived file and a chart are files too. This is also true for a call that the script did not wait for, and for a script that failed or that a stop cut. After the script has a result, nothing runs such a write again.

#### Scenario: A write with no wait

- **WHEN** a script starts a `write_file` call, does not wait for it, and returns
- **THEN** the result of the script comes after the end of the write

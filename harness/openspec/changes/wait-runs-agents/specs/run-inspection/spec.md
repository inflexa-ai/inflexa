# Spec Delta

## Purpose

Expose bounded, unambiguous run listing and targeted inspection. The inspection never waits: the end of a run reaches the subscribed threads as an item of their inbox.

## REMOVED Requirements

### Requirement: Targeted inspection can wait for terminal state within a cutoff

**Reason**: The `wait` tool waits for the inbox of the thread, and the end of a run is an item of that inbox. A second wait in `inspect_run` would poll the ledger for the same fact.

**Migration**: Call `wait`. The input `waitForTerminalSeconds` is gone, and an input that holds it fails the validation.

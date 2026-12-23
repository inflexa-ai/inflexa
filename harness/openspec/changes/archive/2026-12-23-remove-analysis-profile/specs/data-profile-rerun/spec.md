# Spec Delta

## REMOVED Requirements

### Requirement: A running profile always names a non-empty seeded input set
**Reason**: The profile of an analysis is gone.
**Migration**: None. The profile of an index root covers the files (`index-root-data-profile`).

### Requirement: The trigger rejects an unseeded analysis before dispatch
**Reason**: The profile of an analysis is gone.
**Migration**: None. The profile of an index root covers the files (`index-root-data-profile`).

### Requirement: Atomic completed → running re-profile transition
**Reason**: The profile of an analysis is gone.
**Migration**: None. The profile of an index root covers the files (`index-root-data-profile`).

### Requirement: Profile clearance when the input set empties
**Reason**: The profile of an analysis is gone.
**Migration**: None. The profile of an index root covers the files (`index-root-data-profile`).

### Requirement: A profile that covered little of its input set is not reported as fresh
**Reason**: The rule moves to the spec of the profile that stays.
**Migration**: See `index-root-data-profile`.

### Requirement: Structurally familiar new files are absorbed without a model
**Reason**: The rule moves to the spec of the profile that stays.
**Migration**: See `index-root-data-profile`.

### Requirement: Re-profiling is invoked by the embedder, never derived on read
**Reason**: The rule moves to the spec of the profile that stays.
**Migration**: See `index-root-data-profile`.

### Requirement: The result snapshot records the profiled input set
**Reason**: The rule moves to the spec of the profile that stays.
**Migration**: See `index-root-data-profile`.

### Requirement: An analysis with no input files completes without a workflow
**Reason**: The profile of an analysis is gone.
**Migration**: None. The profile of an index root covers the files (`index-root-data-profile`).

### Requirement: The trigger completes an analysis with no input files at once
**Reason**: The profile of an analysis is gone.
**Migration**: None. The profile of an index root covers the files (`index-root-data-profile`).

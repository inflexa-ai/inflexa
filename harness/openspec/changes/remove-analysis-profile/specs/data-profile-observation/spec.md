# Spec Delta

## REMOVED Requirements

### Requirement: The data-profile workflow emits its activity to a durable event stream
**Reason**: The stream had one reader, which followed the profile of an analysis.
**Migration**: None. The status of an index root profile is in its ledger row.

### Requirement: The profile reports activity across its whole duration, not only its agent loop
**Reason**: The stream had one reader, which followed the profile of an analysis.
**Migration**: None. The status of an index root profile is in its ledger row.

### Requirement: The emitted frame is a constant, not an identifier
**Reason**: The stream had one reader, which followed the profile of an analysis.
**Migration**: None. The status of an index root profile is in its ledger row.

### Requirement: The ledger row names the workflow producing a profile's stream
**Reason**: The stream had one reader, which followed the profile of an analysis.
**Migration**: None. The status of an index root profile is in its ledger row.

### Requirement: A profile is observed through the existing run-event read seam
**Reason**: The stream had one reader, which followed the profile of an analysis.
**Migration**: None. The status of an index root profile is in its ledger row.

### Requirement: The embedder hears each settle of a profile
**Reason**: The stream had one reader, which followed the profile of an analysis.
**Migration**: None. The status of an index root profile is in its ledger row.

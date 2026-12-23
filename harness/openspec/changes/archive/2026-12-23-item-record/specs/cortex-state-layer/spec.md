# Spec Delta

## REMOVED Requirements

### Requirement: cortex_artifacts table schema
**Reason**: `cortex_items` holds the outputs (`project-items`).
**Migration**: The migration copies each row. `unrecoverable_at` had no writer, and it goes.

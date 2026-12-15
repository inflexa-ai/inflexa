# Spec Delta

## REMOVED Requirements

### Requirement: Workflow is the sole writer of per-analysis vector index entries

**Reason**: The per-analysis table goes. The file index of the project has its own writers, and a file that the conversation writes is indexed too.

**Migration**: See the `project-file-index` spec, "The writers of the index are harness code paths".

### Requirement: Vector index metadata SHALL include a `type` discriminator

**Reason**: The type is a column of the file index of the project, not a field of a JSON column.

**Migration**: See the `project-file-index` spec, "The index of a project holds the rows of its analyses and of its sources".

### Requirement: Summary markdown indexing uses raw markdown as embedding text

**Reason**: The embedded text of a summary row is composed from its columns, the same as each other row, with the markdown as its description.

**Migration**: See the `project-file-index` spec, "The embedded text is the facts of the row", and the `step-interpretation-summary` spec.

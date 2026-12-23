# Spec Delta

## ADDED Requirements

### Requirement: The CLI gives the view of a project with no analysis

For the scope of a project, the port MUST give each index root that it gives for an analysis of the project, the 50 analyses of the project with the newest `last_activity_at`, and each asked analysis of the project. No analysis is the own one, thus `output` MUST be `null`. The rules for an analysis with a legacy mark and for a source with no pass MUST be those of an analysis scope.

#### Scenario: The view of a project
- **GIVEN** a project with a Local files source and 51 analyses, and an analysis of another project
- **WHEN** the harness resolves the view of the project, and asks for the analysis with the oldest activity and for the one of the other project
- **THEN** the view has the source, the 50 analyses with the newest activity, and the oldest one, and it does not name the analysis of the other project

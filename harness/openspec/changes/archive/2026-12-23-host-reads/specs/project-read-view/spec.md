# Spec Delta

## ADDED Requirements

### Requirement: The read view takes the scope of a project

The port `resolveProjectView` SHALL also get a session whose scope names a project and no analysis. Its view SHALL name the index roots of the project, the newest 50 analyses of the project as `siblings`, and each asked analysis of the project, and SHALL have the `output` `null`. Under that scope, `ReadAccess` SHALL decide the hits of a search. Each other operation of a session SHALL keep the scope of an analysis or of an index root.

#### Scenario: The view of a project
- **GIVEN** a project `P` with the index root `ir1` and the analyses `A` and `B`
- **WHEN** the harness resolves the view for the scope of the project `P`
- **THEN** the view names `ir1`, `A`, and `B`

#### Scenario: Each hit of an analysis has its marker
- **WHEN** `ReadAccess` decides a path of analysis `A` under the scope of the project `P`
- **THEN** the decision carries the marker of `A`, because no analysis is the own one

#### Scenario: An analysis of another project
- **WHEN** `ReadAccess` decides a path of an analysis `D` of another project under the scope of the project `P`
- **THEN** the decision is `out_of_scope`, and the log record names the project

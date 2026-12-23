# Spec Delta

## MODIFIED Requirements

### Requirement: Kill/resume durability is verified end-to-end

The change MUST prove DBOS crash recovery against the embedded runtime, with a live run. The proof is to kill the cli mid-workflow, to boot again, and then to confirm two things: the workflow resumes to a terminal state, and the status views report it.

The proof MUST cover both durable workflow types: the analysis-run path (`executeAnalysis`) and the data profile of a source (`index-root-profile`).

One recovery path reclaims both. There is one runtime and the executor is `local`, and the launch resolves each in-flight workflow by its registered name. Thus the next boot adopts a killed workflow of either type, `recovery_attempts` increments, and the workflow runs to a terminal state under its original id. The status views then report the outcome.

#### Scenario: Killed run resumes on next boot

- **WHEN** the cli is killed while a run workflow is in flight and the cli later boots the runtime again
- **THEN** DBOS recovery resumes the run under the same run id, it reaches a terminal state, and the status view shows the outcome

#### Scenario: Killed data profile resumes on next boot

- **WHEN** the cli is killed while a data-profile workflow is in flight and the cli later boots the runtime again
- **THEN** DBOS recovery resumes the profile under the same workflow id, it reaches a terminal state, and `inflexa source ls` shows the outcome

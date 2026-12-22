## MODIFIED Requirements

### Requirement: The guard refuses repeated calls of the search tools

The planner MUST refuse a search call whose input the run already sent more than the identical-input limit. It MUST refuse a call past the budget of its tool, and a call past the total budget of the run. A refused call gets a refusal that tells the model to continue with the answer it has, and its tool does not run. The guard counts from the recorded calls of the run. It never refuses a terminal tool.

#### Scenario: The same input a third time

- **GIVEN** a run that called `workspace_search` two times with the input `{ "query": "hallmark" }`
- **WHEN** the model calls it a third time with the same input
- **THEN** the call gets a refusal that names the count, the tool runs no listing, and the run continues

#### Scenario: The budget of one tool

- **GIVEN** a run that made twelve calls of `list_available_packages` with twelve different inputs
- **WHEN** the model calls it again
- **THEN** the call gets a refusal that names the budget, and the run continues

#### Scenario: A terminal tool is never refused

- **GIVEN** a run past the total budget
- **WHEN** the model calls `submit`
- **THEN** the call runs

#### Scenario: A replay refuses the same calls

- **WHEN** a recovered run replays its recorded calls
- **THEN** the guard refuses the same calls as in the first run

## REMOVED Requirements

### Requirement: An unavailable answer does not invite a retry

**Reason**: The planner has no reference listing.
**Migration**: None.

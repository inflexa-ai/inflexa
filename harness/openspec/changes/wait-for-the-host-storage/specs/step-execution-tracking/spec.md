## MODIFIED Requirements

### Requirement: cortex_step_executions table schema

The system MUST maintain a `cortex_step_executions` table with these columns:

- `run_id` (TEXT, NOT NULL), `step_id` (TEXT, NOT NULL), and `analysis_id` (TEXT, NOT NULL)
- `wave` (INTEGER, NOT NULL), the topological level for the UI layout, not a scheduling barrier
- `agent_id` (TEXT, NOT NULL) and `status` (TEXT, NOT NULL)
- `started_at` (TEXT, nullable), `completed_at` (TEXT, nullable), and `duration_ms` (BIGINT, nullable)
- `error` (TEXT, nullable), `attempts` (INTEGER NOT NULL DEFAULT 1), and `last_error_class` (TEXT, nullable)
- `finish_reason` (TEXT, nullable), `hit_max_steps` (INTEGER NOT NULL DEFAULT 0), and `blocked_reason` (TEXT, nullable)
- `child_workflow_id` (TEXT, nullable)
- `usage` (JSONB, nullable), the token usage rollup of the step
- `files_not_stored` (JSONB, nullable), the files of the step that the host does not hold: a list of `{ path, error }`

Primary key MUST be `(run_id, step_id)`. The table MUST have no `exec_id`
column and no `sandbox_ref` column. The lease table of the sandbox module
records the machine of a step (see the sandbox-leases spec).

Indexes MUST exist on `(analysis_id)` and `(child_workflow_id)`. There MUST be
no index on `(status) WHERE sandbox_ref IS NOT NULL`, and no composite
`(status, sandbox_ref)` index.

A versioned migration MUST add `usage`, and another one `files_not_stored`. A row that a migration finds MUST keep a null value in the new column, and no backfill runs.

#### Scenario: Step execution starts

- **WHEN** a sandbox-step child workflow body begins
- **THEN** a row is inserted with `status="running"`, `agent_id`, `wave`, `analysis_id`, `child_workflow_id`, and `started_at`
- **AND** if a row already exists for `(run_id, step_id)` it is updated (`ON CONFLICT (run_id, step_id) DO UPDATE`), resetting `completed_at`, `duration_ms`, `error`, `files_not_stored` to NULL and `attempts` to 1

#### Scenario: wave carries topological level only

- **WHEN** a step row is inserted
- **THEN** `wave` carries the topological level of the step, for the UI layout
- **AND** the dependency-gated scheduler of the parent decides the start order, not `wave`

#### Scenario: Vestigial columns removed on startup

- **WHEN** the state module initialises
- **THEN** the `thread_id`, `execution_id`, `resources`, and `summary` columns are dropped from `cortex_step_executions` if present

#### Scenario: The exec id column and the active-sandbox index are dropped

- **GIVEN** a database whose `cortex_step_executions` has the `exec_id` column and the `idx_cortex_step_exec_active_sandbox` index
- **WHEN** the migration `20261005120000_drop_the_active_exec_tracking` runs
- **THEN** the table has no `exec_id` column and no `idx_cortex_step_exec_active_sandbox` index, and each other column keeps its data

#### Scenario: The sandbox reference column is dropped

- **GIVEN** a database whose `cortex_step_executions` has the `sandbox_ref` column
- **WHEN** the migration `20261030120000_lease_the_sandboxes` runs
- **THEN** the table has no `sandbox_ref` column, and each other column keeps its data

# Spec Delta

## MODIFIED Requirements

### Requirement: TemplateCatalog supplies custom templates without reading disk
The harness SHALL define a `TemplateCatalog` interface on `AgentCatalog` (optional, defaulting to an empty catalog) that lists latest valid custom templates, fetches a versioned custom template (`custom/<id>@<n>`) with its contract, script, and optional companion files, and pins a version when a plan references it. A `custom/<id>@<n>` reference MUST resolve in the `TemplateCatalog` of the analysis of the plan or the run. It MUST NOT resolve in a catalog of the process or of a user. `pin` MUST be optional, for a host whose published versions are immutable.

#### Scenario: Empty catalog when host provides none
- **WHEN** a host omits `templates` on `AgentCatalog`
- **THEN** the harness treats the custom template catalog as empty and makes no planner discovery changes

#### Scenario: Fetching a versioned custom template
- **WHEN** the harness resolves `custom/<id>@<n>`
- **THEN** it reads the contract, entrypoint script, and optional companion files from `TemplateCatalog.get(id, version)`

#### Scenario: Two projects with one template id
- **GIVEN** two analyses whose projects each hold a different `custom/my-de@1`
- **WHEN** a step of each analysis runs `custom/my-de@1`
- **THEN** each step renders the template of its own project

#### Scenario: A personal template is not visible to the planner
- **GIVEN** a template that only the personal library of `u1` holds
- **WHEN** the planner of an analysis of `u1` lists the custom templates
- **THEN** the list does not hold that template

### Requirement: Planner discovery, validation, and version pinning
The planner SHALL discover custom templates via an inline template index in its instructions (id, latest version, one-line description, `realizes`, and declared `packages`) when the formatted index fits within a 2,000-token budget; above that budget, the harness SHALL replace the index with a one-line notice and attach a `find_template` tool supporting exact method id lookup and text search over descriptions and notes. `submit_plan` SHALL validate every `custom/...` template reference against the catalog of the analysis and call `TemplateCatalog.pin(id, version)` on that catalog, when the catalog gives `pin`, for each pinned custom template on accepted plans.

#### Scenario: Small catalog injects inline index
- **WHEN** custom templates exist and the formatted index fits within the token budget
- **THEN** the planner instructions include the template index and `find_template` is not attached

#### Scenario: Large catalog switches to find_template
- **WHEN** the formatted index exceeds the token budget
- **THEN** the planner instructions carry a one-line notice and `find_template` is attached for lookup by method id or text query

#### Scenario: Unknown custom template rejected at submit_plan
- **WHEN** the planner submits a step with an unknown or unversioned `custom/...` ref
- **THEN** `submit_plan` rejects the plan with an actionable issue listing valid refs or prompting lookup

#### Scenario: Pinning custom templates on submit_plan
- **WHEN** `submit_plan` accepts a plan referencing `custom/<id>@<n>`
- **THEN** the harness invokes `TemplateCatalog.pin(id, n)` on the catalog of the analysis so the host freezes version `n`

#### Scenario: A catalog with no pin
- **GIVEN** a catalog of the analysis that gives no `pin`
- **WHEN** `submit_plan` accepts a plan referencing `custom/<id>@<n>`
- **THEN** the plan is accepted, and the harness calls no pin

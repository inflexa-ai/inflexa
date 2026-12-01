# custom-templates Specification

## Purpose
TBD - created by archiving change custom-templates. Update Purpose after archive.

## Requirements

### Requirement: TemplateCatalog supplies custom templates without reading disk
The harness SHALL define a `TemplateCatalog` interface on `AgentCatalog` (optional, defaulting to an empty catalog) that lists latest valid custom templates, fetches a versioned custom template (`custom/<id>@<n>`) with its contract, script, and optional companion files, and pins a version when a plan references it.

#### Scenario: Empty catalog when host provides none
- **WHEN** a host omits `templates` on `AgentCatalog`
- **THEN** the harness treats the custom template catalog as empty and makes no planner discovery changes

#### Scenario: Fetching a versioned custom template
- **WHEN** the harness resolves `custom/<id>@<n>`
- **THEN** it reads the contract, entrypoint script, and optional companion files from `TemplateCatalog.get(id, version)`

### Requirement: Local literal renderer and composite TemplateSource router
The harness SHALL render custom templates locally using the typed `{{slot}}` literal substitution engine shared with `local-slots.ts`, producing a `RenderResponse` with optional `snapshot`, optional `method`, optional `environment`, and optional companion `files`. A composite `TemplateSource` router SHALL route `custom/...` refs to the local renderer and other refs (`tpl-*`) to the knowledge client.

#### Scenario: Rendering a custom template without a knowledge client
- **WHEN** `run_template` runs on a step with `custom/my-de@1` and no knowledge client is configured
- **THEN** the router resolves the contract and renders the script locally with typed R or Python literals, stages any companion files via the workspace mutator, writes the entrypoint script under `<id>.<ext>` (without a `custom/` prefix), and executes it in the sandbox

#### Scenario: Knowledge template and custom template coexist
- **WHEN** both a knowledge client and a `TemplateCatalog` are configured
- **THEN** `tpl-*` refs route to the knowledge client and `custom/...` refs route to the local renderer

### Requirement: Step-level template reference with read-side fallback
`AnalysisStep` SHALL carry `template?: string` at the step level, independent of `grounding`. Read-side helpers (`resolveTemplateContract`, plan validation, plan views, briefing, and `restoreSkeletonGrounding`) SHALL read `step.template ?? step.grounding?.template` so persisted plans remain readable, while newly submitted template steps set `step.template`.

#### Scenario: Custom template step without knowledge grounding
- **WHEN** a plan step has `kind: "template"`, `template: "custom/my-de@1"`, and no `grounding`
- **THEN** `validatePlan` accepts the step and step dispatch resolves the custom template contract and attaches `run_template`

#### Scenario: Grounded step using a custom template
- **WHEN** a skeleton step has `grounding.settings` and the planner sets `step.template` to a custom template realizing that method
- **THEN** `restoreSkeletonGrounding` preserves the custom template and keeps `grounding.settings`, and `bindTemplateContract` binds matching settings to the custom template slots

### Requirement: SkeletonStep carries method id and label
`SkeletonStep` SHALL include `method?: { id: string; label: string }` from the central procedure step so the planner can match a skeleton step's method id against a custom template's `realizes` list exactly.

#### Scenario: Skeleton step exposes method identity
- **WHEN** `buildPlanSkeleton` constructs a step whose central procedure step has a `method`
- **THEN** the skeleton step carries `method: { id, label }`

### Requirement: Planner discovery, validation, and version pinning
The planner SHALL discover custom templates via an inline template index in its instructions (id, latest version, one-line description, `realizes`, and declared `packages`) when the formatted index fits within a 2,000-token budget; above that budget, the harness SHALL replace the index with a one-line notice and attach a `find_template` tool supporting exact method id lookup and text search over descriptions and notes. `submit_plan` SHALL validate every `custom/...` template reference against the catalog and call `TemplateCatalog.pin(id, version)` for each pinned custom template on accepted plans.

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
- **THEN** the harness invokes `TemplateCatalog.pin(id, n)` so the host freezes version `n`

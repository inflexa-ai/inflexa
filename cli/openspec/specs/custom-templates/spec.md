# custom-templates Specification

## Purpose
TBD - created by archiving change custom-templates. Update Purpose after archive.

## Requirements

### Requirement: Disk layout, contract defaults, drafts, and freeze-at-pin versioning
The CLI SHALL store custom templates under `~/.config/inflexa/templates/<id>/<n>/` containing `TEMPLATE.md`, the entrypoint script, and optional companion files. `TEMPLATE.md` requires only `name`, `description`, and `parameters` (inferring `language` from the entrypoint extension, defaulting parameter `adaptable` to `true`, `type` to `string`, and `required` from absence of `default`, with the markdown body as `notes`). A version with parse or validation errors SHALL remain on disk as a draft with gaps and never enter the runnable catalog. `pin(id, version)` SHALL write a `.pinned` marker inside `<id>/<n>/`; any subsequent edit or `--replace` import of a pinned latest version SHALL write version `n + 1` instead of mutating `n`.

#### Scenario: Editing an unpinned version updates in place
- **WHEN** a user or agent updates a template whose latest version `n` is not pinned
- **THEN** the update writes to `<id>/<n>/` in place

#### Scenario: Editing a pinned version allocates the next integer version
- **WHEN** a user or agent updates or `--replace` imports a template whose latest version `n` has a `.pinned` marker
- **THEN** the CLI writes `<id>/<n+1>/` and preserves `<id>/<n>/` untouched

#### Scenario: Draft with gaps does not block boot
- **WHEN** a template folder has malformed frontmatter, missing entrypoint, or undeclared `{{slot}}` markers
- **THEN** listing surfaces the draft with its gaps and the runnable `TemplateCatalog` excludes it

### Requirement: Composite TemplateSource wiring without knowledge plane
The CLI composition root MUST give the local `TemplateCatalog` as the templates of its one `AgentCatalog`, and the optional `KnowledgeClient`. The harness builds the template router for the owner of each run from them. Thus a custom template step runs with or without a configured knowledge plane. The CLI MUST NOT build the router itself.

#### Scenario: Running a custom template with no knowledge client
- **WHEN** the CLI boots without a knowledge client
- **THEN** the router of each run still reads the local `TemplateCatalog`

### Requirement: CLI template commands and agent policies
The CLI MUST give `inflexa template ls`, `show`, `render`, `import`, `export`, and `rm`, each with an explicit `AgentPolicy`. `ls`, `show`, `render`, and `export` MUST be `auto`. `import` and `rm` MUST be `blocked`, because a chat changes a template through the customization tools of the harness. `template rm` MUST refuse to delete a pinned version without `--force`.

#### Scenario: Dry-run rendering a template
- **WHEN** a user or agent runs `inflexa template render <id-or-dir> --slots <json>`
- **THEN** the CLI validates and renders the template locally and outputs the rendered script or validation issues

#### Scenario: Refusing removal of a pinned version
- **WHEN** `inflexa template rm <id>` targets a pinned template without `--force`
- **THEN** the command fails with a clear refusal naming the pinned version

### Requirement: Customization HTTP routes for templates
The local server SHALL expose `/api/v1/templates` (`GET`), `/api/v1/templates/import` (`POST`), `/api/v1/templates/:id` (`GET`, `DELETE`), `/api/v1/templates/:id/export` (`POST`), and `/api/v1/templates/:id/file` (`GET`, `PUT`, `DELETE`) for GUI inspection and editing, honoring freeze-at-pin versioning on writes.

#### Scenario: Editing a template file through the GUI route
- **WHEN** `PUT /api/v1/templates/:id/file` writes a file on a pinned latest version `n`
- **THEN** the server clones version `n` to `n + 1`, applies the edit in `n + 1`, and returns the updated template detail at version `n + 1`

### Requirement: Plan view source metadata and template-creator skill
Plan step views SHALL surface step-level `template` and its source (`custom` vs `knowledge`), and the TUI step detail dialog SHALL display `template` even when `grounding` is absent. The CLI SHALL ship and locally attach the built-in `template-creator` skill to `inflexa`.

#### Scenario: Un-grounded custom template step in TUI detail
- **WHEN** a plan step has `template: "custom/my-de@1"` and no `grounding`
- **THEN** `planStepDetailLines` displays the template reference cleanly

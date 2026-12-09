# customization-import Specification

## Purpose
The shared import pipeline turns the files of a skill, a template, or an agent into a draft with its gaps. Each host uses the same pipeline, and the host only fetches the files.

## Requirements

### Requirement: The pipeline takes files, never a location

The pipeline MUST take the item kind and a map from a relative path to the bytes of a file. It MUST NOT read a disk, a network, or a database. The host MUST fetch the files and refuse a link or a special file before the call. The pipeline MUST NOT import a Node built-in module, thus a browser can run it. Refer to `harness-embedder-exports` for its export path.

#### Scenario: The same files give the same draft

- **GIVEN** the same skill files from a local directory and from an upload
- **WHEN** each host runs the pipeline
- **THEN** the two drafts are equal

### Requirement: The pipeline applies the limits

The pipeline MUST refuse an item with more than 64 files or with a file of more than 512 KB. It MUST refuse an absolute path, a path with `..`, and a file that is not UTF-8 text. Each refusal MUST name the path and the limit.

#### Scenario: A file over the limit

- **WHEN** a skill holds a file of 600 KB
- **THEN** the pipeline refuses the item, and the refusal names the file and the limit of 512 KB

#### Scenario: Too many files

- **WHEN** a template holds 65 files
- **THEN** the pipeline refuses the item, and the refusal names the limit of 64 files

### Requirement: A skill and a template give a draft with gaps

The pipeline MUST parse a skill from its `SKILL.md` frontmatter, and a template from its `TEMPLATE.md` and its entrypoint script. A problem that a person can repair MUST become a gap of the draft, not a refusal. A draft with a gap MUST NOT be published.

#### Scenario: A template with an undeclared slot

- **WHEN** a template script holds `{{alpha}}`, and `TEMPLATE.md` declares no `alpha`
- **THEN** the pipeline gives a draft with a gap that names `alpha`

#### Scenario: A skill with no description

- **WHEN** a `SKILL.md` has no `description` in its frontmatter
- **THEN** the pipeline gives a draft with a gap that names the frontmatter

### Requirement: An agent file of another harness converts

The pipeline MUST convert an agent file of Claude Code, GitHub Copilot, or Gemini CLI into an executor, because a person makes only an executor. The input takes no role. The conversion MUST keep the name, the description, and the prompt. It MUST drop each tool that the role gives, and map each MCP tool reference to a server name. A tool that maps to nothing MUST become a gap.

#### Scenario: A Claude Code subagent

- **GIVEN** a Claude Code subagent with the tools `Read`, `Bash`, and `mcp__lims__query`
- **WHEN** the pipeline converts it
- **THEN** the draft attaches the MCP server `lims`, and it holds no `Read` and no `Bash`

#### Scenario: An unknown tool

- **WHEN** an agent file names the tool `WebBrowser`
- **THEN** the draft holds a gap that names `WebBrowser`

### Requirement: A reference check uses the references that the host gives

The host MUST give the names of the known connectors, MCP servers, and skills of the target. The pipeline MUST give a gap for each attachment that the target does not know. The draft MUST still hold the attachment.

#### Scenario: A skill that the target does not have

- **GIVEN** a target with no skill `lipidomics`
- **WHEN** an agent file attaches `lipidomics`
- **THEN** the draft attaches `lipidomics` and holds a gap that names it

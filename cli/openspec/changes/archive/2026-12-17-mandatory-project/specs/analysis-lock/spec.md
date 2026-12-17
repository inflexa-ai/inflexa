## ADDED Requirements

### Requirement: A change of the sources of a project takes no analysis lock

A change of the sources of a project MUST take no analysis lock. The source routes are under `/api/v1/projects/:projectId/sources`, outside the path prefix of an analysis, thus the analysis check of the server does not run for them. An add or a remove of an item writes no provenance of an analysis (`project-view`, "PROV records project and sibling reads"), thus no signed chain needs the fence. The `inflexa source` commands are clients of the local server, and their process MUST acquire no lock. The `manage_sources` tool runs inside a chat turn in the server process, and it MUST acquire no additional lock.

#### Scenario: A source changes while a different process holds an analysis of the project

- **GIVEN** an analysis of project `p1` whose lock a different live process holds, for example `inflexa run --plan`
- **WHEN** `inflexa source add counts.csv --project p1` runs
- **THEN** the server adds the item to the Local files source of `p1`, and the command writes no lock file

#### Scenario: The agent tool adds an item with no additional lock

- **WHEN** the agent adds an item inside a chat turn, after the approval of the person
- **THEN** the change runs in the server process, and no additional lock is acquired

## MODIFIED Requirements

### Requirement: A command that boots its own runtime holds the analysis lock

The dev `inflexa run --plan` boots a runtime in its own process and writes the provenance of its run there. It SHALL acquire the per-analysis instance lock after the analysis is resolved and before the runtime boots or any state is mutated. A conflict SHALL print a message naming the analysis and the fact that another instance holds it, and exit non-zero without booting. The lock SHALL be released through the exit hook of the process, and the process-liveness reclaim and ownership-checked release requirements apply unchanged to this holder.

A command that is a client of the local server (`inflexa chat`, `inflexa run --status`) SHALL take no analysis lock in its own process. The local server holds the lock for each request that such a command sends.

#### Scenario: A command on a free analysis proceeds

- **WHEN** `inflexa run --plan` targets an analysis that no live process holds
- **THEN** the lock is acquired under the analysis id and the command proceeds to boot

#### Scenario: A command on a held analysis is refused

- **WHEN** `inflexa run --plan` targets an analysis whose lock the local server or a different command holds
- **THEN** it prints the conflict to stderr and exits non-zero before booting the runtime

#### Scenario: Command exit releases the lock

- **WHEN** `inflexa run --plan` finishes (success, failure, or detach)
- **THEN** the lock is released through the exit hook and a subsequent process can acquire it

#### Scenario: A client command takes no lock

- **WHEN** `inflexa chat` or `inflexa run --status` runs against an analysis
- **THEN** its own process writes no lock file, and the local server holds the lock of the analysis

## REMOVED Requirements

### Requirement: Input changes run under the lock of the local server

**Reason**: An analysis has no inputs. The data that a person names is a source of the project (`project-sources`), and its change writes no provenance of an analysis. Requirement "A change of the sources of a project takes no analysis lock" replaces it.

**Migration**: Use `inflexa source add` and `inflexa source rm` in place of `inflexa inputs add` and `inflexa inputs remove`.

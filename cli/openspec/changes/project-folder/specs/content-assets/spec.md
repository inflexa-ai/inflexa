## MODIFIED Requirements

### Requirement: First run materializes bundled content under the data directory

On a release-build boot, before the skills pre-flight existence gate, the system SHALL ensure the embedded archive is extracted to `join(env.contentDir, <contentHash>, {"skills","assets"})` — where `env.contentDir` is `content` in the data root, a peer of `models/` — and SHALL resolve `skillsDir` to that directory when no config override is set. Extraction SHALL be atomic (extract into a temporary sibling directory, then `rename` onto the hash-named directory) and idempotent (an already-present hash directory is reused without re-extracting).

The materialization MUST give back the assets directory beside the skills tree. The warm-path check MUST cover each of the two, thus a hash directory that holds one of them is not reused as complete.

#### Scenario: Fresh install extracts and boots

- **WHEN** a freshly installed binary boots with an empty data directory and no `skillsDir` override
- **THEN** the embedded archive is extracted to `contentDir/<hash>/{skills,assets}`, the pre-flight gate passes, and the harness reads the skills from that directory

#### Scenario: Already-extracted content is reused

- **WHEN** the hash directory already exists from a prior run
- **THEN** boot resolves to it without re-extracting

#### Scenario: A partial extract is never resolved to

- **WHEN** extraction is interrupted before completion
- **THEN** no partially-written tree is visible under the final hash name (the atomic `rename` never happened), and the next boot re-extracts cleanly

## MODIFIED Requirements

### Requirement: A client reads and writes each file of a skill

`GET /api/v1/skills/<name>/file?path=<path>` MUST give one file of a skill as text. `PUT /api/v1/skills/<name>/file` MUST write one file of a custom skill, and MUST make the folders of the path. `DELETE /api/v1/skills/<name>/file?path=<path>` MUST delete one file of a custom skill. These rules MUST apply:

- The path MUST be relative to the skill folder, with no `.` or `..` segment. A path that leaves the folder, also through a link, MUST be refused.
- A file that is not UTF-8 text, or that is larger than 512 KiB, MUST be refused.
- A built-in skill MUST refuse each write and each deletion.
- A `SKILL.md` MUST keep frontmatter that parses, with a `name` equal to the skill name. A deletion of the `SKILL.md` MUST be refused.
- A `SKILL.md` for a name that no skill has MUST make a new custom skill.
- A custom skill whose `SKILL.md` does not parse MUST still take a read and a write, so that a client can correct it.

The read and the write MUST answer with `digest`, a digest of the bytes of the file. The write MUST carry `baseDigest`, with the rules of the file of a custom agent (`custom-agents`): a base that is not the file on the disk MUST get 409 `stale_revision`, and the server MUST write nothing. A write to a path that holds a link, a folder, or another special entry MUST get 400 `validation_error`.

#### Scenario: The GUI adds a reference to a custom skill

- **WHEN** a client writes `references/pcr.md` of `lab-protocols`
- **THEN** `inflexa skill show lab-protocols` lists the file, and a read gives its text

#### Scenario: A path that leaves the skill

- **WHEN** a client reads `../x.md` of `lab-protocols`
- **THEN** the server answers `validation_error`

#### Scenario: Two windows save one skill file

- **GIVEN** two clients that read the `SKILL.md` of `lab-protocols`
- **WHEN** each client writes its text with the digest that it read
- **THEN** the first write changes the file, the second one gets 409 `stale_revision`, and the file holds the first text

#### Scenario: The skill file is gone

- **GIVEN** a client that read `references/pcr.md` of `lab-protocols`
- **WHEN** the file is deleted, and then the client writes with the digest that it read
- **THEN** the server answers 409 `stale_revision`, and the file stays deleted

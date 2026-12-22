## ADDED Requirements

### Requirement: The CLI binds the project downloads

The CLI MUST bind the port `projectDownloads` of the harness. `folderOf` MUST give the download folder of the project of the session (`project-sources`, "A project has a download folder"), and MUST make the folder when it is absent. It MUST give the free space of the disk, less 1 GiB, as the most bytes that a call can add. It MUST refuse with a text that names `inflexa project downloads set` when no folder passes the source rules. The CLI MUST add the hosts of the config key `downloads.autoApproveHosts` to the known hosts of the harness. The CLI MUST have no reference store: no `refs` command, no `geo` command, no `refs` config key, and no `--refs` option of setup.

#### Scenario: The agents can download

- **WHEN** the server boots the harness runtime
- **THEN** the conversation agent and the step agents have `download`, and a download writes into the download folder of the project

#### Scenario: A project with no usable folder

- **GIVEN** a project whose home folder is the home folder of the person, and no setting
- **WHEN** an agent downloads a file
- **THEN** the call fails with a text that names `inflexa project downloads set`, and nothing is written

#### Scenario: A host of the config

- **GIVEN** `downloads.autoApproveHosts` with `data.example.org`
- **WHEN** an agent downloads from `data.example.org`
- **THEN** the download runs with no ask

## REMOVED Requirements

### Requirement: Existing local reference store is mounted read-only into sandboxes

**Reason**: A download is a normal file of the project. The reference store is gone.
**Migration**: Move the files of the old store into a folder, and add it with `inflexa source add`.

### Requirement: The CLI binds reference downloads

**Reason**: "The CLI binds the project downloads" replaces it.
**Migration**: Move `refs.autoApproveHosts` of the config to `downloads.autoApproveHosts`.

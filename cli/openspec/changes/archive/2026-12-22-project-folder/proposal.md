## Why

A person who starts an analysis in a folder must add that folder before an agent can read it. A download lands in a store of the machine, or in the folder of one analysis, and needs an add step too. The project folder is the files of the project, thus no add step must be necessary.

## What Changes

- The project folder is a standing item of the Local files. The source rules stay: the home folder and the root of a disk are refused, and a path that starts with a dot stays hidden.
- The CLI binds the port `projectDownloads` of the harness. A download lands in the download folder of the project, which a person can set, and each analysis of the project can read it at once.
- One question for each project before a copy, when the disk cannot link the files.
- **BREAKING** An open of a chat starts no model. The server reads the facts of the files with no model, and the profile starts after a message of a person, or a refresh that a person asks for.
- **BREAKING** `inflexa refs`, `inflexa geo download`, the reference store with its settings, the option `--refs` of setup, and the target `reference_store` of `POST /api/v1/open-directory` go. `refs.autoApproveHosts` becomes `downloads.autoApproveHosts`.

## Capabilities

### Modified Capabilities

- `project-sources`: The standing item, the download folder, the stage of a download, the copy question, and the profile after a message.
- `harness-runtime`: The port of the downloads in place of the reference store.
- `geo-input-download`, `reference-data-provisioning`: Removed.
- `prov-harness-bridge`: The download event.
- `data-model-storage`: The new columns.
- `local-server`, `data-profile-launch`, `tui-harness-chat`: The profile after a message, the copy question, and no reference folder.
- `agent-cli-tool`, `artifact-open`, `cli-core`, `content-assets`, `dev-commands`, `setup-answers`, `tui-stream-blocks`: The names of the removed commands and of the store.

## Impact

- An analysis reads each file of its project folder. A person who does not want that starts in another folder.
- A person with files in the old store moves them into a folder and adds it. Nothing moves by itself.
- Another web client of the local server must drop the target `reference_store` and must show the copy question. The API version does not change.

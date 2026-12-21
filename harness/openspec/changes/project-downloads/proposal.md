## Why

An agent has three ways to get data from the internet, and each one puts the files in a different place: the reference store, `imports/` of one analysis, or a folder that a person must add as a source. The reference store is a second file system with its own mount, listing tool, and settings, and no other analysis sees a cloned file. A download must be a normal file of the project.

## What Changes

- Add one tool, `download`, for each host. It takes the URLs of one host, a GEO Series, a GitHub repository with a ref and a directory, or the name of a curated dataset.
- Add one port, `ProjectDownloads`. The host gives a download folder, the harness writes the files into it and tells the host when they are complete, and the host makes them project files.
- Record the source of each downloaded file in a ledger. A later request for the same source gives the files that the project has. A step that reads the file names its source in the lineage, also in an analysis that did not ask for the download.
- Compute the hash of a file from the bytes of its transfer, with no second read.
- **BREAKING** Remove `download_ref`, `clone_github_repo`, `list_available_refs`, `/mnt/refs`, `refStorePath`, `refStorePvc`, `resolveRefStores`, `referenceDownloads`, and `imports/`. The `clone-repository` session event becomes `download`.
- **BREAKING** `knowledge_recommend` no longer names a collection of the reference store.
- Move the names and the URLs of the curated datasets from the CLI into the harness.
- Split the profile of an index root. `refreshIndexRootFacts` reads the paths, sizes, formats, and headers in the host, with no model and no sandbox. `triggerIndexRootProfile` runs the model only for groups that have no description.

## Capabilities

### New Capabilities

- `project-downloads`: The download tool, the port of the download folder, the rules of a transfer, the ledger of the sources, and the curated datasets.

### Modified Capabilities

- `ref-store`, `reference-downloads`, `github-clone`: Removed.
- `index-root-data-profile`: The free facts, and the trigger after a message of a person.
- `provenance-seam`, `explicit-input-classification`: The download event, and the source of a downloaded input.
- `workspace-layout`, `session-file-sync`: No `imports/`.
- `docker-sandbox-provider`: No reference mount.
- `connectors`: The `github` connector holds the search only.
- `harness-tools`, `harness-sandbox-agents`, `per-agent-tool-allowlist`, `tool-call-values`, `script-tools`, `planner-call-guard`, `knowledge-plane-tools`, `matched-negative-gene-set`: The names of the removed tools and of the store.

## Impact

- Each host: the settings of the reference store go. A host that wants downloads binds `projectDownloads`. A host with no port gives no agent the tool.
- An owner can no longer turn off only the copy of a GitHub repository (`disabledTools: ["clone_github_repo"]`). Each repository still asks the person.
- A new table in the harness schema. No old data moves.
- The prompts of the conversation agent, the planner, and the data profiler, and the evals that script the removed tools.

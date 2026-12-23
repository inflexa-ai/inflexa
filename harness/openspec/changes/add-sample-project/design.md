# Design

## Context

`findDatasets` reads names and first bytes, and `detectSets` groups by name. Both have unit tests over small trees made in memory. The local server and the viewers of the web clients need the same files. The CI job of the harness has Bun, Node, and Python with no scientific library.

## Goals / Non-Goals

**Goals:** true files, equal bytes at each run on one platform, no new job and no download in CI.

**Non-Goals:** realistic size, benchmark data, the grouping of the model, the upload to a deployment.

## Decisions

- **The files are in git.** The writers are a Python environment of more than 1 GB. A test that makes the files would download it in each CI run. The files together are a few MB. Thus the tests, the web clients, and the upload read a folder, and only a person who changes the study needs Python. Alternative: make them in the test, refused for the download and the time.
- **Python, run by `uv run --script`,** as the derivation scripts of the figure gallery are. The scientific writers exist only there. `uv lock --script` pins each library, because a new version can change the bytes.
- **One shape for each entry.** A single file is an entry with one member. Thus a reader of the manifest has no second case for datasets, index files, and parts.
- **`group` is the group of the names, and `misfit` marks a member that does not belong.** The harness groups by name with no model, and the profile agent splits the group later. The two facts must not be one field, or the test needs a model.
- **The test compares the members of a group and not the rendered template.** The template is a text of the harness, and the manifest must not copy it.
- **The check is a second script with its own libraries.** A writer that reads its own file proves little.
- **The folder is `harness/sample-project/`,** because the harness decides what a dataset is. The npm package takes only `dist/`.

## Risks / Trade-offs

- [The files make each clone larger] → The generator stops above a limit for the sum, and above a limit for one file.
- [A library writes a random ID or the time] → The generator gives a fixed value, and two runs are compared.
- [A long name does not fit on Windows, where the CLI tests also run] → The long name has 150 characters.
- [Git changes line ends on Windows] → `.gitattributes` turns this off for the folder.

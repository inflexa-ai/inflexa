## Why

An agent gets each file of the internet with one tool, `download`. The kernel can record the copy of a repository only. A file from a URL, a GEO Series, or a curated dataset has no record of where it came from.

## What Changes

- **BREAKING** The event `files_downloaded` replaces `repository_cloned`. It holds the files of one download, each with its source.
- An `input_used` event can name the source of a downloaded file. Thus a step of an analysis that did not ask for the download still chains the file to its source.
- The lineage read model labels a source with its URL or its commit, not with its identifier.

## Capabilities

### Modified Capabilities

- `prov-kernel`: The download event, and the source of an input.

## Impact

- Each host maps the `download` event of the harness in place of `clone-repository`.
- A stored document keeps its statements: a verification and a lineage walk read them as before. The kernel only stops the write of new `inflexa:CloneRepository` activities.
- `SPEC.md` and the golden fixture change.

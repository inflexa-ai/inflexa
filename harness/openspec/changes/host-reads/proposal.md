# Proposal

## Why

A host can show a person only what a harness read gives. Four reads are missing. The rules of the file search live inside the tool of the agent, thus a route of a host would copy its access decision. No read says how many files the datasets of an analysis hold, thus a count of files and a list of items disagree. The words that an agent wrote about a file reach a host only through a search. The preferences of a person come as one read with no limit, with each replaced preference in it.

## What Changes

- One function searches the files that a session can read. The tool of the agent and a route of a host call it. It holds the reach, the access decision, and the rule that an output and its copy in a drive are one hit.
- The function finds by path, by column name, and by type with no model call, in pages with a cursor. A caller that gives the embedding of the text also gets the hits by meaning, with no cursor.
- A person can search a project with no analysis open. The read view takes the scope of a project. **BREAKING** for an embedder: `resolveProjectView` gets a session whose scope can have the kind `project`.
- A read gives, for a list of analyses, the count of the folder datasets of each one and the count of their files, in one statement.
- A read gives the note of each path of a list for one analysis, in one statement, thus a host that lists the files from another service can show what each file is. `FileNote` gets an optional `title`, which nothing writes yet.
- The view `about-me` gives a page of the active preferences, the newest first, with a cursor. **BREAKING** for a caller of the view: `limit` is required. The unused `since` of this view goes.
- Each read of the preferences selects the active ones in SQL and has a bound.

The hits of the agent stay the same, with one exception: a search for only the files of a drive also hides the copy of an output when the list of the view does not name its analysis. It already hid the copy for a listed analysis.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `project-file-index`: the search is one function for an agent and for a person, with pages for a search by name. A read gives the notes of a list of paths.
- `project-read-view`: the port and the access decision take the scope of a project with no own analysis.
- `project-items`: a read gives the count of the datasets and of their files for a list of analyses.
- `memory-module`: `about-me` gives pages, and each read of the preferences has a bound.

## Impact

- **Code:** `workspace/` (the search function, `read-access.ts`, `project-view.ts`), `tools/workspace/workspace-search.ts`, `state/file-search.ts`, `state/analyses-metrics.ts`, `state/file-notes.ts`, `state/timeline.ts` (it shares the text form of a cursor), `memory/postgres-store.ts`, the reads of `memory/postgres-memory.ts`, `memory/port.ts`, and `index.ts`. In the CLI, only the port `resolveProjectView`.
- **Embedders:** the two breaking points above. No body of the local API changes.

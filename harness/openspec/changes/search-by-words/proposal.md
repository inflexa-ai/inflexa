# Proposal

## Why

A search finds a file only when the whole typed text is a part of its path or equals a column name. Thus `raw counts` does not find `raw_counts.csv`, and no search finds a file by the words of its note without a model. A hit does not say why it is there. A search also does not say that it could not read a drive, thus a person or an agent can believe that a file does not exist.

## What Changes

- A search splits the typed text into words. A file matches when each word is in its path, its columns, or its own note. Quoted text stays whole.
- The order of the hits is: the whole text in the name, each word in the name, then the path, the columns, and the note.
- Each hit says which word is where, with the text and the position to mark. **BREAKING:** `FileHit.match` and the type `FileHitMatch` go, and `FileHit.why` comes.
- Each hit of a file gives the time of the file, and the title of its own note.
- Each page names the index roots of the view that the search did not read, with a reason.
- A search with more than 16 words gives an error.
- The harness keeps the time of the last listing of an index root.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `project-file-index`: the match by words, the reason, the time, and the title of a hit, and the index roots that were not read.
- `project-items`: an index root keeps the time of its last listing.

## Impact

- **Database:** one migration adds `cortex_index_root_profiles.listed_at`. It fills no row. An index only if the measurement needs one.
- **Code:** `state/file-search.ts`, `workspace/file-search.ts`, `tools/workspace/workspace-search.ts`, `tasks/index-root-items.ts`, `state/index-root-profiles.ts`, `index.ts`, and the canned search results in `evals/`.
- **Hosts:** a route passes `why`, `fileTime`, `title`, and `unread` with no change. The cursor has a new form, and no host keeps one between releases.

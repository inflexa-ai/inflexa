## Why

A host can protect a drive: its files then have no preview and no extract. The search still shows the notes of these files, their titles, and the names of their columns, and it ranks them by meaning. A note is an extract of the content. Thus a person or an agent can read content of a protected drive through the search.

## What Changes

- **BREAKING for a host:** each index root of the read view gets the necessary boolean `protected`. A view with no value is refused.
- **BREAKING for a host:** the view and each sibling get the necessary boolean `outputsProtected`, because an output place that is `null` does not tell if the outputs were on a protected drive.
- A search finds a file of a protected index root by its name and its path only. The hit has no words, no title, and no kind. The index root gives no hit by meaning, no group, and no dimension.
- An output that is stored on a protected index root obeys the same rule, also when the view does not name that index root any more.
- The rule is in the statement, before the count and the limit of the hits.
- **BREAKING for a host:** `queryFileNotes` takes the open index roots, the output place, and `outputsProtected` of the view. It applies the rule of the search, thus a host needs no rule of its own.
- After a new mount of an open drive, which gets a new id, the notes of its outputs come back with the first listing.
- The answer names the protected index roots in `namesOnly`, beside `unread`. The search tool of the agent gives the same.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `project-read-view`: an index root of the view says if it is protected.
- `project-file-index`: the search of a protected index root.

## Impact

- `src/workspace/project-view.ts`, `src/workspace/file-search.ts`, `src/state/file-search.ts`, `src/state/file-notes.ts`, and `src/tools/workspace/workspace-search.ts`. No migration.
- The CLI gives `protected: false`, because the local app has no protected drive.

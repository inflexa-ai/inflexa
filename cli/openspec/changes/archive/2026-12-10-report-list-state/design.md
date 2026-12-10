# Design

## Context

The harness change `report-list-state` adds `reportPage` to each thread of `listThreads`, and `ownerKind` and `threadId` to each entry of `queryArtifactPage`. The cli route maps a harness thread to `ThreadSummary` in `toThreadSummary`, and it spreads each artifact entry into `ArtifactEntry`.

## Goals / Non-Goals

**Goals:**

- The list routes give the new values on the wire, with no new request.

**Non-Goals:**

- No change of the single-thread routes. A client that opens one report reads its version as before.
- No change of the TUI but the type of the thread list that it reads.

## Decisions

### Only the list route carries `reportPage`

`toThreadSummary` serves each thread route. The list route adds `reportPage` from the listed thread, and the other routes give no key. The wire type of the list is `ListedThreadSummary`, which is `ThreadSummary` with a required `reportPage`. Thus a client of the list needs no case for an absent key, and `getThread`, which each turn uses, gets no join.

Alternative: put the state on `getThread` too. It adds two joins to a hot read for a value that no single-thread client asks for.

### The artifact entry spreads the harness entry

The route spreads the harness entry, thus `ownerKind` and `threadId` reach the wire through the type. The names are the names of the artifact list of Nexus, thus a client reads one shape from each host.

## Risks / Trade-offs

- [A client that reads `role=step_output` as run files only sees session files] → Flamme Results asks `role=step_output`, thus it shows the session files with no run, as Lumen Results does in the cloud. The pull request names the change.

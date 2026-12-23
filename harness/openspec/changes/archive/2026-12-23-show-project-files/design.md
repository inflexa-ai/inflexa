# Design

## Context

`ReadAccess` decides each path that an agent names, and gives the canonical path. `workspace_search`, `list_files`, and `download` give a project file as `/project/{indexRootId}/...`. `show_file` asks `ReadAccess` too, and then refuses the kind `index_root`, because no host could resolve it when the tool was written. The CLI can now: the spec `project-view` of the CLI has the scenario "A project file of a card opens the original".

## Goals / Non-Goals

**Goals:**

- The agent shows each file that it can read.
- A client gets enough to resolve each entry, live and after a reload.

**Non-Goals:**

- A chart from a CSV of the project.
- The change of the web clients.
- A check that the file exists. The card resolves its file when it opens (`display-cards`).

## Decisions

**The canonical path, and no second marker.** An entry of a project file holds `path: "/project/{indexRootId}/..."`. The path names the drive, and it is the form that each other tool and the lineage use. A field such as `fromIndexRoot` would hold the id a second time, and it would let an entry carry two markers. A path of an analysis has no leading slash, thus the two forms cannot be mixed up. The requirement "An output of another analysis carries a marker" of `project-read-view` says already that a path under `/project` carries none.

**One function names the file of an entry.** The id of a card, the check for a repeated file, and the CLI each need the path that is unique in the project. The first and the third build it by hand, and the second uses `path` alone, which is wrong for two analyses. `fileReferencePath(entry)` in the contracts gives it, and the three use it.

**The schema obeys the type.** The object of the schema `satisfies Record<keyof FileReferenceEntry, z.ZodType>`. A search over all part types showed that `fromAnalysis` is the only field that a schema does not have.

**One type.** `card-builders.ts` holds its own copy of the entry type and of the card type. The copies go, and the builder uses the types of the contract.

**A root is refused.** `/B` gives an entry with an empty path, which the schema refuses, thus the card goes with no word to the agent. `/project/{id}` names a whole drive. Both give `invalid_path`.

## Risks / Trade-offs

- A web client of an earlier release shows a card of a project file as absent. → The release adopts the harness and the clients together. The pull request names the consumers.
- The name of the drive is not on the card. → The path holds its id, and a client knows the names of the drives of a project.

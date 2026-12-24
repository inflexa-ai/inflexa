# Design

## Context

`searchReadableFiles` already takes the scope of a project, and the caller gives it the vector of the text. The part `semantic` of the statement gives the nearest notes that hold not each word, and half of the limit is theirs.

## Decisions

### 1. The headers hook gets the scope of a project, and `Scope` does not

`Scope` reaches each sandbox, lease, run, and usage record, where a project is no valid answer. Thus it stays as it is. Only an embedding has no such owner. `ResolvableSession`, the session of the headers hook, takes a `ReadScope` (an analysis, an index root, or a project), and `embed` takes a `ResolvableSession`. An `AgentSession` is one too, thus no caller changes. `ProjectScope` and `ReadScope` move to `auth/types.ts`, beside the other scopes.

`scopeResource` stays for a `Scope`. A host that reads the scope in its hook gets a type error until it handles a project. That is wanted: a silent default would bill the wrong owner.

### 2. The value is a field of the provider

The similarities of two models are not on one scale, thus the value sits beside `dimensions`. It is optional, because a person can set up a model that nobody measured. A search takes it beside the vector, and the type makes the caller give it, thus no caller can forget it. `null` means that the model has no value.

`createEmbeddingProvider` passes the value of its deps. It knows the value of its default model, `text-embedding-3-small`, and exports it, because a gateway can serve the same model under another id. Such a host gives the exported value.

### 3. The statement applies the rule

The rule is in `semantic`, before its limit. A filter after the statement would leave the places of the dropped hits empty, although hits by words wait for them. A hit by words keeps its place at each similarity.

### 4. The value of a model is measured

The measurement embeds invented notes of two projects with nothing in common, 53 and 10 of them, with the text that the harness embeds. 18 searches have a right file that only the meaning finds. The other searches have none: 45 pairs of a search and a project for other work, office words, and noise, and 30 pairs of a search of one project over the other.

For `bge-small-en-v1.5` (q8_0), the built-in model of the CLI:

| Lowest similarity | Right files kept | Nothing for a search with no file | Nothing over the other project |
| --- | --- | --- | --- |
| 0.54 | 18 of 18 | 12 of 45 | 3 of 30 |
| 0.60 | 16 of 18 | 30 of 45 | 10 of 30 |
| 0.62 | 16 of 18 | 33 of 45 | 15 of 30 |
| 0.64 | 16 of 18 | 38 of 45 | 21 of 30 |
| 0.66 | 14 of 18 | 40 of 45 | 24 of 30 |

For `text-embedding-3-small`:

| Lowest similarity | Right files kept | Nothing for a search with no file | Nothing over the other project |
| --- | --- | --- | --- |
| 0.26 | 18 of 18 | 29 of 45 | 8 of 30 |
| 0.28 | 17 of 18 | 32 of 45 | 13 of 30 |
| 0.30 | 16 of 18 | 34 of 45 | 16 of 30 |
| 0.32 | 15 of 18 | 36 of 45 | 19 of 30 |
| 0.35 | 14 of 18 | 40 of 45 | 22 of 30 |
| 0.40 | 12 of 18 | 42 of 45 | 27 of 30 |

The value of this model is 0.30, the middle of the gap between 0.289 and 0.318. It loses the files of `treatment` (0.269) and `batch effect` (0.289). They were at the places 35 and 22 of the notes, and the 16 others are at the places 1 and 2. The gap is narrower than the one of bge-small, thus the margin is smaller: the file of `cell type` is at 0.318, on the first place.

For both models, the two groups overlap, thus no value is without a loss. For bge-small, 16 of the right files are at 0.655 or higher, and two are at 0.555 and 0.589. The value is 0.62, the middle of that gap. A lost right file is worse than a weak hit, thus the value does not go to the edge of the gap.

The rule also applies to the agent, because one function serves both. The 22 searches of the change `search-by-words`, each with the file that it must find, ran over a real database with the limit of 8 of `workspace_search`:

| Provider (bge-small) | Right file in the first 8 | What changes |
| --- | --- | --- |
| before | 20 of 22 | |
| lowest similarity 0.62 | 19 of 22 | `treatment` loses its file, which was at place 7. `treatment response` goes from 5 to 7, because hits by words take the free places |
| no value, at most 5 hits | 20 of 22 | none |

The ranks of the agent with `text-embedding-3-small` are not measured, because that run needs the model for each search.

With 0.62, a search such as `volcano plot` gives its one file and no weak hit. Before, it gave 7 weak hits beside it.

### 5. The name comes from the view that decided the hit

A name from a second read can be the name of a right that ended. The view of an analysis session holds no name of its own analysis, thus `ownerName` is `null` for its own files, and only there. The name is cleaned as each other display name.

## Risks

- A short search of one general word can lose its hits by meaning. With each of the two models, `treatment` does not give the table of treated against placebo by meaning. The words still match.
- The set is small and invented. A model whose notes are of a different kind can need a new measurement.

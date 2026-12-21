## Context

`repository_cloned` records an activity that uses a commit entity and generates each copied file. The key of a file entity is its path and its hash, thus a later read of the file in the same document resolves to the entity that the copy generated. A project file has the path `/project/{indexRootId}/...` in each document, thus the same key works for a download.

## Goals / Non-Goals

**Goals:** one event for each kind of source; the same source records from a download and from a read.

**Non-Goals:** no change of the chain, the signature, or the attestation; no new node kind in the lineage read model.

## Decisions

1. **The source sits on the file, not on the event.** Each file of a GEO Series or a URL list has its own URL. One activity with many sources needs no event for each file.
2. **Two source entities.** A repository keeps the entity `commit-{digest}`. Each other source is `source-{digest}` with its URL and, when they exist, the accession, or the dataset and its version. The digest covers each of those fields, thus two entities with one identifier never differ in an attribute.
3. **`input_used` takes an optional `download`.** It writes the source entity and the edge `deriv-source-{fileDigest}`, the same edge that a download writes. In a document that holds the download and the read, the two merge.
4. **A source has a `prov:label`.** The read model gives a source as a node of the kind `file` today, and a new kind breaks each exhaustive consumer. The label makes the node readable with no new kind.

5. **The lineage walk goes from a file to its source.** The walk goes over the generation and the usage edges only, and a file that a step reads with no download event has neither. A `used` edge from the activity to each source is no alternative: a walk from one file then reaches the sources of its siblings. The derivation from the analysis stays out of the walk.

## Risks / Trade-offs

- [A host that still emits `repository_cloned` does not compile] → The event union is closed, thus the compiler names the place.

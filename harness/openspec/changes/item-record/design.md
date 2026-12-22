# Design

## Context

See proposal.md for the reason. `HostFiles` lists a root in pages with a path, a version, a size, and a time. The pages have no promised order. The scan of a profile already holds one listing of at most 100,000 files in memory.

A version is opaque. The working copy of an output and its stored copy have different versions, but the same bytes.

## Goals / Non-Goals

**Goals:** one record for one thing. The facts always land. No type lets an agent write a fact. A trigger with no change writes no item.

**Non-Goals:** a note of a project about a file of a drive. The upload of outputs. The hash of an output in the provenance. The removal of `data/inputs`.

## Decisions

### Two tables, because facts and words change for different reasons

An item exists with no note. A profile replaces notes and never an item. *Alternative:* one table with the note as columns: a group and a dimension have no file, and a second scope of notes needs a second row.

```ts
type ItemOwner =
    | { readonly kind: "analysis"; readonly analysisId: string }
    | { readonly kind: "index_root"; readonly indexRootId: string };

type ItemShape =
    | { readonly kind: "file" }
    | { readonly kind: "dataset"; readonly dataset: "zarr" | "10x" | "indexed" | "dicom"; readonly members: number };

/** `null` columns: nobody read the header. */
type ItemFacts = { readonly path: string; readonly sizeBytes: number; readonly format: string | null; readonly columns: readonly string[] | null };

/** A file that the harness did not write: the port gives its version. */
type ListedItem = ItemFacts & ItemShape & { readonly version: string; readonly modifiedAt: string };

/** A file that the harness wrote for an analysis. */
type WrittenItem = ItemFacts & { readonly origin: ItemOrigin };
type ItemOrigin =
    | { readonly by: "step"; readonly runId: string; readonly stepId: string; readonly role: "output" | "summary"; readonly hash: string;
        readonly artifactType: string; readonly template: ArtifactTemplate | null }
    | { readonly by: "run"; readonly runId: string; readonly role: "synthesis" }
    | { readonly by: "thread"; readonly threadId: string; readonly hash: string }
    | { readonly by: "analysis"; readonly hash: string };
```

The words of a note are `FileNote`, and its kind is `FileKind`. `contracts/file-notes.ts` holds the one list of the kinds, for the schema of the submission, the text of the prompt, and the type.

```ts
type StoredNote =
    | { readonly target: "item"; readonly path: string; readonly note: FileNote }
    /** The summary of a step or the synthesis of a run. The role is on the item. */
    | { readonly target: "text"; readonly path: string; readonly words: string }
    /** `null`: no agent described the group yet. */
    | { readonly target: "group"; readonly key: string; readonly name: string; readonly pattern: string; readonly files: number; readonly note: FileNote | null;
        /** The header of one file of the group. `null`: nobody read one. */
        readonly header: { readonly path: string; readonly columns: readonly string[] } | null }
    | { readonly target: "dimension"; readonly key: string; readonly name: string; readonly seenIn: readonly DataProfileVariationPlace[] };
```

The key is the owner and the path. A check of the table gives each row exactly the columns of its kind.

### A listed item has a version, and a written item has a hash

No reader needs the version of an output, the migration cannot give one, and it is wrong after the output goes to the storage. The hash of an output stays for two readers: the pin of a report and the provenance. **No new reader may use it.** The pass over the provenance after inflexa#1095 decides if it stays. A listed item never has a hash. The staged input files of an analysis (`data/inputs`) are listed items with the owner `analysis`, because a host still starts their profile.

### The scope of a note is its owner

A note on a thing of an index root belongs to the drive. A note on a thing of an analysis belongs to the project of that analysis, which `cortex_analysis_projects` names (`cortex_file_index_projects` with its true name). *Alternative:* a column with the id of the project. It repeats the record, and a move of an analysis must then change each note. A note of a project about a file of a drive needs the column, and no writer of it exists.

### The harness writes the items of a drive

`syncIndexRootItems` runs in the workflow of each attempt of a profile and in the refresh of the facts. A trigger only claims the row and starts the workflow, because a host triggers many drives in one request, and a listing can take minutes. Thus a drive with no file completes in its workflow, with no model.

1. It lists the drive through `ReadAccess`, up to the ceiling of the scan (100,000 files), and finds the datasets.
2. It reads the stored items in pages of 1,000 by their key, and compares path and version. An equal pair writes nothing.
3. It writes the changed and the new items, and deletes the items that the listing does not name, in pages.

A listing that stopped at the ceiling deletes nothing, because an unlisted file can exist. An item whose version changed loses its columns and keeps its note and its group. The count, the bytes, and the digest over path and version that a profile stores come from this listing.

*Alternatives:* a merge of two sorted streams needs an order that the port does not promise. A mark on each seen row writes each row on each trigger.

An item of an index root references the row of its profile with `ON DELETE CASCADE`. Thus one delete removes a drive, and a late writer of a removed drive fails. A sync first makes the row `pending` when it is absent.

A sync of a refresh and one of a profile of one drive at one time can write an older listing last. The trigger after the last change repairs it, the same as for the profile.

### Columns come only from a header that was read

A header read for each table of a drive costs one request for each file. The profile reads the header of one file of each group and of each noted table, and it writes these columns to those items, guarded by the version. The columns of an output come from its step folder at the registration.

The note of a group holds the columns too, with the path of the file that they come from. A query for a column name matches a group by them. The hit is the group, one time, with its pattern and its count, and it says that the columns are those of the group and names that file. Thus each file of the group is found through its group, no item claims a header that nobody read, and 3,000 tables with one column name do not fill the answer.

### A profile names the group of an item

`group_key` of an item is the key of the note of its group. The writer of the notes changes only the rows whose value differs, and only while no newer profile of the owner wrote its notes. A path hit with no own note shows the words of its group. The semantic search reads notes only, thus 3,000 equal files give one hit with no window function.

### No model is asked about an output

The scan of a drive collects the folder names of its paths, and one query for each 1,000 names gives those that are the id of an analysis. A file below such a folder stays out of the menu, of the facts, and of the partition. Its item exists. A drive that holds only outputs has an empty profile.

Another project finds such a file by its columns, thus its item needs them, and no profile reads its header. The host read this header at the registration of the step. After the write of its items, a sync copies the columns of each output of a known analysis to the drive item with the same path below the folder of the analysis, when its version is the stored version that the host recorded for the output. A folder with the name of an analysis, or an equal size, proves no bytes. One statement, and no read of a byte.

A person can give an output folder a name with no id of the analysis. The profile of a drive has no view, thus it cannot know such a folder, and it describes these files like each other file. A search in a project still gives one hit, because the view names the place.

### One hit for one file

`ProjectView` gives `output: { indexRootId, folder } | null` for the own analysis and for each sibling. `folder` can be `""`. A local host gives `null`. A drive item is the item of an analysis when its index root is that of the place, and its path is the folder and then the path of the item. The statement drops that drive item before the limit, else it takes the place of a hit. The analysis item wins: it has the note of the step and the path that an agent already knows.

A project that does not hold the analysis has no such place. It finds the drive item by its path and its columns, and never the note.

The managed host reads the same field from the service that owns the project (`output` of the view and of each sibling), thus it passes the value on.

The view lists at most 50 siblings. The search already asks the port for the analyses of its hits that the list does not name. The answer gives their output places. When a hit of the first statement is a drive file of such a place, the tool searches one more time with these places. This is the one refill that the tool has today, thus a search sends at most two statements.

### Datasets are found by their metadata, on a drive only

The names of the listing give the candidates, and one batch of bounded reads proves them.

| Dataset | Candidate | Proof | Path of the item |
| --- | --- | --- | --- |
| `zarr` | a folder with `zarr.json`, `.zgroup`, or `.zarray`, and no candidate above it | the top level of the JSON names `zarr_format` 2 or 3 | the folder |
| `10x` | a folder with exactly one matrix, one barcodes, and one features or genes file, plain or `.gz` | the header of the matrix is MatrixMarket | the folder |
| `indexed` | a file with its index beside it, by the rule of the companions | the names | the data file |
| `dicom` | a folder with 2 or more `.dcm` files | up to 8 files of it, spread over their names, have one Series Instance UID | the folder |

A candidate with no proof stays files. The version of a dataset is a digest over the path and the version of each member. A member has no item. Another file in a 10x folder or a DICOM folder keeps its own item.

**The files of an output store keep one item each in this change.** A managed host selects the files to upload by the rows of a step, one id for each file. One item for a store loses the upload of its members. A note on an output dataset stays a note on a group. It changes with the upload of that host.

### An embedding is optional

The items of a step land in its registration, which fails the step as today. The notes land after it. When the embedding fails, the note lands with none: a search finds the item by path and column. The check of a synthesis reads the items of the run, thus it is always on. A session file has no note, thus its write calls no embedding provider.

### The answer of `workspace_search` keeps its shape

`type` keeps its values, computed from the owner, the origin, and the target. `includeRaw` and `bundleTitle` go: nothing gives them a meaning.

### An input edge names a version

`InputRef.hash` holds the identity of the bytes with its scheme: `sha256:…`, or `version:…` for a project file. The readers of the lineage already split the scheme. The item alone does not prove the bytes: a file can change after the last sync, and then the step read other bytes than the item names. Thus the reconcile also asks the port for the version of each file now, from the listing of its folder. An edge needs two facts: the item is older than the start of the step, and the version now is that of the item. A version never comes back, thus the file did not change between them. Each other read gives no edge and a warning, also when the host gives no listing: the loss of an edge costs less than the loss of a step. The reconcile asks only for the files that have an item or a row of the ledger, because one question lists a folder.

A member of a dataset has no version of its own in a record, and a check of the dataset lists all of it. Its name must be that of a member, because a 10x folder and a DICOM folder can hold other files. Its edge names the version of the dataset from the last sync, and a chunk that changed after that sync is not seen. The record of the mount service replaces both rules.

### The download ledger holds the version, and no item is its parent

A file of a 10x download is a member of a dataset, thus it has no item, and a parent item deletes its row. The row holds the path, the size, and the version that the port gave after the placement. It references the row of the profile of the index root, thus the removal of a drive deletes it.

A row speaks for its file while the version now is that of the row. Each reader has the version now: a listing and a stat give it. A search hit uses the version of its item. Before the tool gives an earlier download in place of a transfer, it asks the port for the versions of its files. A sync deletes the rows whose file the listing does not name, but no row that came after the start of the listing.

### A host records the version of a stored output

A managed host stores an output in a drive after its registration. `recordStoredFiles` writes the index root and the version of the stored copy to `stored_index_root_id` and `stored_version` of the item, when the sizes are equal. A version is unique only for one path of one index root, thus the version alone names no bytes. `stored_version` is not `version`, which is the identity of a listed item. A write of other bytes clears both.

The drive lists a stored output before or after the host records it. Thus the sync and `recordStoredFiles` each copy the columns of the output to the file of the drive, and the later one of the two sees both rows.

The size is the only check. A rewrite with the same size between the copy and the record gives the item the version of the older copy.

## Risks / Trade-offs

- [The workflow of a profile lists the drive] → 100 requests for 100,000 files. The port gives pages, and the ceiling bounds them. A recovery lists again.
- [The chunks of a large store count against the ceiling] → the sync reports a cut listing and deletes nothing.
- [Prefixed 10x files, for example of GEO, are no dataset] → they stay files and form groups.
- [An unchanged drive with many outputs starts a profile] → it absorbs with no model, as today.
- [The search joins two tables] → a measurement on 50,000 items and notes, against the numbers of the statement it replaces.

## Migration Plan

One migration of Postgres and one of SQLite, in a release with a downtime.

- `cortex_artifacts`, and the rows `output`, `summary`, `synthesis`, and `output-group` of `cortex_file_index`, go into the two tables with their embeddings.
- The items of the drives are not copied. The next trigger lists them. The profiles of the drives become `pending`.
- `cortex_downloads` is made again with no row, because no release holds it.
- Each `search_*` table goes. An analysis that nobody opened since the last release loses the descriptions of its outputs, not its files. A drop holds its locks until the commit, thus a host with more than about 1,000 such tables must raise `max_locks_per_transaction` first.
- The CLI stages each source again one time, because its new table starts empty.
- There is no way back.

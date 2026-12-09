# ref-store Specification

## Purpose

Bioinformatics analysis needs large pre-staged reference data — single-cell
atlases, CellTypist models, marker panels, gene signatures, normal-tissue
references, gene-ID mappings, and network/pathway/gene-set resources (OmniPath,
Reactome, PROGENy, CollecTRI, DoRothEA, WikiPathways, MSigDB, LINCS, HPA, …).
This data is too large to bake into the sandbox image and must not be fetched at
runtime (sandboxes have no network). It lives in a shared **reference store**
mounted **read-only** into every sandbox container at `/mnt/refs`.

Agents discover what is staged through the `list_available_refs` tool
(`src/tools/sandbox/list-available-refs.ts`), which inspects the filesystem
actually mounted at `/mnt/refs`. Catalog receipts and a legacy `registry.json`
may enrich that inventory, but neither metadata source defines what files are
available. No environment variables are injected for the ref store; the tool
is the sole discovery surface.

The store is supplied by the embedder in one of two ways:
- **Single flat store** (local mode): the Docker backend bind-mounts a host
  directory (`refStorePath`), and the Kubernetes backend mounts a read-only PVC
  (`refStorePvc`) at `/mnt/refs`.
- **Per-session multi-store resolver** (`resolveRefStores(session)`): resolves
  `{ writable?, readOnly[] }` per session. Each mount carries a `mountName`
  (`""` for flat `/mnt/refs`, or a single path segment for a sibling mount at
  `/mnt/refs/<mountName>`), a `hostPath`, and optional Kubernetes `pvc` /
  `subPath` and byte caps (`maxFileBytes`, `maxStoreBytes`).

How the reference data is *built, versioned, and published* is
owned by a separate reference-store build pipeline in another repository and is
out of scope here — this spec describes only the runtime mount contract,
filesystem-driven discovery, and optional metadata enrichment.

## Requirements

### Requirement: The reference store is a read-only mount at /mnt/refs

When a reference store is configured, the sandbox container SHALL receive each
configured store as a **read-only** mount at `/mnt/refs` (when `mountName` is
`""`) or at `/mnt/refs/<mountName>` (when `mountName` is non-empty).

The Docker backend SHALL evaluate each host directory (`refStorePath`, or each
mount's `hostPath` returned by `resolveRefStores(session)`) at **each sandbox
creation** — never from a snapshot taken at embedder boot — and SHALL bind-mount
it iff the path is, at that moment, a real directory (symlinks rejected: the
bind authority must itself be the store, not an indirection). The Docker backend
SHALL NOT create a bind whose host source is missing, since the engine would
auto-create a root-owned directory at that path. A missing host directory at
creation time SHALL be treated as "no store yet" — a normal cold state, skipped
without a warning (deliberately unlike the lib store's missing-store path, which
is a degradation and warns).

The Kubernetes backend SHALL mount `refStorePvc` at `/mnt/refs` when
`resolveRefStores` is absent. When `resolveRefStores` is set, the Kubernetes
backend SHALL resolve the session's mounts before creating the Job, SHALL
pre-create `writable.hostPath` (`mkdir(..., { recursive: true })`) before Job
creation so the PVC `subPath` exists at pod start and mid-step downloads appear
immediately over shared storage, and SHALL emit a read-only `volumeMount` at
`/mnt/refs` (when `mountName` is `""`) or `/mnt/refs/<mountName>` for every
resolved store that carries a `pvc` (with its `subPath` when set). Multiple
mounts backed by the same PVC claim name SHALL share one `volume` entry.

When neither `refStorePath`, `refStorePvc`, nor `resolveRefStores` yields a
mount, the container SHALL receive no `/mnt/refs` mount.

#### Scenario: Docker bind-mounts the host ref store read-only

- **GIVEN** `refStorePath` is set and names an existing host directory
- **WHEN** a Docker sandbox is created
- **THEN** the container has a read-only bind of that directory at `/mnt/refs`

#### Scenario: A store installed mid-session is visible to the next sandbox

- **GIVEN** `refStorePath` is set but the directory does not exist when the embedder boots
- **WHEN** the directory is created (e.g. a reference download completes) and a Docker sandbox is created afterwards
- **THEN** the container has a read-only bind of that directory at `/mnt/refs`, without any runtime restart

#### Scenario: A missing store is skipped without side effects

- **GIVEN** `refStorePath` is set but the directory does not exist at sandbox creation
- **WHEN** a Docker sandbox is created
- **THEN** the container has no `/mnt/refs` mount, no directory is created at `refStorePath`, and no warning is logged

#### Scenario: A symlinked store path is not a bind authority

- **GIVEN** `refStorePath` names a symlink (even one resolving to a directory)
- **WHEN** a Docker sandbox is created
- **THEN** the container has no `/mnt/refs` mount

#### Scenario: Kubernetes mounts the ref-store PVC read-only

- **GIVEN** `refStorePvc` is set
- **WHEN** a sandbox pod spec is built
- **THEN** the pod mounts that PVC read-only at `/mnt/refs`

#### Scenario: Kubernetes mounts multiple resolved stores and pre-creates the writable path

- **GIVEN** `resolveRefStores` resolves a writable store (`mountName: "project"`, `pvc: "project-refs"`, `subPath: "proj-1"`, `hostPath: "/mnt/project-refs/proj-1"`) and a read-only store (`mountName: "shared"`, `pvc: "shared-refs"`)
- **WHEN** a Kubernetes sandbox is created
- **THEN** `/mnt/project-refs/proj-1` is created before the Job is submitted
- **AND** the pod mounts `project-refs` (subPath `proj-1`) read-only at `/mnt/refs/project` and `shared-refs` read-only at `/mnt/refs/shared`

#### Scenario: Kubernetes deduplicates volumes sharing one PVC claim

- **GIVEN** `resolveRefStores` resolves two mounts backed by the same PVC claim name with different `subPath`s
- **WHEN** a sandbox pod spec is built
- **THEN** the pod declares one `volume` for that PVC and both `volumeMounts` reference it

#### Scenario: No ref store configured

- **GIVEN** neither `refStorePath`, `refStorePvc`, nor `resolveRefStores` yields a mount
- **WHEN** a sandbox is created
- **THEN** the container has no `/mnt/refs` mount

### Requirement: References are discoverable via the list_available_refs tool

The harness MUST give a `list_available_refs` tool. The tool reads the reference store on the host file system, and it gives each path at `/mnt/refs` (when `mountName` is `""`) or `/mnt/refs/<mountName>`, where a sandbox mounts the store. Thus the conversation agent and the planner can read the store before a sandbox exists. A step agent reads the same bytes as its mount.

When `resolveRefStores` is bound, the tool MUST resolve the session's stores per call via `resolveRefStores(ctx.session)`. Otherwise it MUST fall back to a single flat root (`refStorePath` when given, `/mnt/refs` otherwise) with `mountName: ""`. When browsing `/mnt/refs` with named mounts, the tool MUST list each mounted store root as a directory entry at `/mnt/refs/<mountName>`. Drilling into `/mnt/refs/<mountName>/...` MUST scan that mount's `hostPath`. Searching with `query` at `/mnt/refs` MUST search across all mounted stores. When `resolveRefStores` is bound, whether download guidance is included (`canDownload`) MUST be determined dynamically per call from whether `resolved.writable` is present. The tool MUST do a check of each root before it reports. When no root exists, the tool MUST give an unavailable store.

The tool MUST accept an optional path below `/mnt/refs`. With no path, the tool MUST give a bounded summary of the root. With a path, it MUST give that subtree. Each result MUST use an absolute `/mnt/refs/...` path. The tool MUST NOT resolve a symlink, and it MUST NOT list the `.inflexa/` directory of any store. A result that a limit cut MUST say so.

The tool MUST give an unavailable store, an empty store, and a populated store as data, with no error. The tool reads no manifest, no receipt, and no catalog. The files on disk are the whole inventory.

#### Scenario: Arbitrary mounted files are available without a manifest

- **WHEN** `/mnt/refs/user/cohort/reference.h5ad` exists and no record names it
- **THEN** `list_available_refs` gives that path in the root summary or in a bounded subtree result

#### Scenario: Store is mounted but empty

- **WHEN** the read root exists and contains no reference data
- **THEN** the tool gives an empty store, not a missing store

#### Scenario: A query that matches nothing with the download tool

- **GIVEN** an agent that has `download_ref`
- **WHEN** a query matches no reference in a populated store
- **THEN** the content says that no reference matches and that the sandbox has no network
- **AND** it says that the agent can download the reference into the store

#### Scenario: A query that matches nothing names the store as the only source

- **GIVEN** an agent that does not have `download_ref`
- **WHEN** a query matches no reference in a populated store
- **THEN** the content says to report the reference as absent

#### Scenario: Store is not mounted

- **WHEN** the read root does not exist or is not a directory
- **THEN** the tool gives an unavailable store with a note, and no error

#### Scenario: An unconfigured embedder reads the container mountpoint

- **GIVEN** an embedder that gives no `refStorePath`
- **WHEN** the tool reads the store
- **THEN** it reads `/mnt/refs`, and it gives the same result as an embedder that gives `/mnt/refs`

#### Scenario: Deep inventory is bounded

- **WHEN** a subtree is larger than the limit of the scan or of the output
- **THEN** the tool gives the bounded entries and a note to use a narrower path

#### Scenario: Traversal outside the store is rejected

- **WHEN** the optional path is outside `/mnt/refs` or contains `..`
- **THEN** the tool gives an out-of-scope result and reads nothing outside the store

#### Scenario: The source record is not reference data

- **WHEN** the store holds `.inflexa/sources.jsonl`
- **THEN** no listing and no search result names a path under `/mnt/refs/.inflexa`

### Requirement: The conversation agent reads a reference file on the host

The script read tools of the conversation agent (`read_table`, `list_archive`, and `read_pdf`) MUST read a file of the reference stores by the `/mnt/refs` path that `list_available_refs` gives. The read MUST resolve the stores of the session with the same rule as `list_available_refs`: `resolveRefStores(ctx.session)` when bound, with the writable store and each read-only store at `/mnt/refs/<mountName>`, and otherwise one flat store at `/mnt/refs` from `refStorePath`, or from `/mnt/refs` on the host. A named store MUST win over a flat store for its first path segment.

The read MUST NOT follow a symlink at any component of the path, and it MUST NOT read the `.inflexa/` directory of a store. A path with `..` or an empty segment MUST be refused. Such a path MUST read as outside the reference stores. A path that no store holds MUST read as absent, and the refusal MUST name `list_available_refs`. The caps of a script read apply unchanged. The call record of the read MUST name the `/mnt/refs` path, thus the provenance of a derived file chains to the reference file and its hash.

A host that binds no reference stores to the script tools MUST read a `/mnt/refs` path as outside the analysis.

#### Scenario: A downloaded count table reads in a script

- **GIVEN** `resolveRefStores` resolves a writable store `org-1` that holds `ftp.ncbi.nlm.nih.gov/geo/counts.tsv.gz`
- **WHEN** a script of the conversation agent reads `/mnt/refs/org-1/ftp.ncbi.nlm.nih.gov/geo/counts.tsv.gz` with `read_table`
- **THEN** the call gives the rows of the table
- **AND** its call record names that path and the hash of the compressed file

#### Scenario: A file of a read-only store reads in a script

- **GIVEN** `resolveRefStores` resolves a read-only store `catalog` that holds `genesets/hallmark.csv`
- **WHEN** a script reads `/mnt/refs/catalog/genesets/hallmark.csv`
- **THEN** the call gives the rows of the table

#### Scenario: A symlink in a store is not followed

- **GIVEN** a store that holds a symlink to a file outside the store
- **WHEN** a script reads the path of the symlink, or a path through a symlinked directory
- **THEN** the call fails as outside the reference stores, and no byte outside the store is read

#### Scenario: Store metadata is not reference data

- **WHEN** a script reads a path under `/mnt/refs/<mountName>/.inflexa/`
- **THEN** the call fails as outside the reference stores

### Requirement: No environment variables are injected for the reference store

The sandbox container SHALL NOT receive any reference-store environment
variables. The mount plan SHALL emit no ref-store env; agents discover reference
paths exclusively through `list_available_refs`.

#### Scenario: No ref-store env on the container

- **WHEN** a sandbox is created with a reference store mounted
- **THEN** the container env contains no reference-store variables

### Requirement: Discovery takes a quick look at each file

For each file that a listing or a search gives, `list_available_refs` MUST give a look at the start of the file. The look gives the format, and the first lines of a text file. The look MUST read at most 16 KB, and it MUST decompress the start of a gzip file. A query MUST match the path and the text of the look, with no case.

#### Scenario: A file found by its content

- **GIVEN** `/mnt/refs/mine/sets.gmt`, whose first line starts with `HALLMARK_APOPTOSIS`
- **WHEN** an agent calls `list_available_refs` with the query `hallmark`
- **THEN** the result names `/mnt/refs/mine/sets.gmt` with its first lines

#### Scenario: A compressed table

- **GIVEN** a `.tsv.gz` file in the store
- **WHEN** a listing gives it
- **THEN** its look gives the columns of the first line of the decompressed text

#### Scenario: A binary file

- **GIVEN** an `.h5ad` file in the store
- **WHEN** a listing gives it
- **THEN** its look gives the format and no text

### Requirement: The look at a file is cached

The tool MUST keep each look in a cache. The key is the store path, the size, and the modification time of the file. The tool MUST NOT read a file whose key is in the cache. The cache MUST be in `<store>/.inflexa/peek-cache.json` when the host can write the store, and in memory otherwise. A call MUST make at most 200 new looks. A file past that limit MUST match on its path only, and the result MUST say so.

#### Scenario: A second call reads no file

- **GIVEN** a call that looked at each file of the store
- **WHEN** a second call lists the same files, and no file changed
- **THEN** the second call reads no file content

#### Scenario: A changed file

- **GIVEN** a cached look of a file
- **WHEN** a file of a different size replaces the file
- **THEN** the next call looks at the file again

#### Scenario: A read-only store

- **GIVEN** a store that the host process cannot write
- **WHEN** a call looks at files
- **THEN** the call succeeds, and the cache stays in memory

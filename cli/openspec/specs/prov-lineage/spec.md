# prov-lineage Specification

## Purpose
Answer "where did this file come from?" (and "what came from this file?") by
traversing the generation/usage edges the provenance recorder already writes —
resolution of a record reference (exact path/hash/prefix, substring search, or
QName identifier) into the recorded entity and activity space, the backward and
forward walks, and their tree/JSON/dot/mermaid renderings.

## Requirements

### Requirement: A file reference resolves to file entities in the shared QName space

The prov module MUST resolve a lineage file reference against the `inflexa:file-*`
entities of the stored PROV document of the analysis. A match is an exact
`inflexa:path`, an exact `inflexa:hash`, or a hash prefix that matches exactly one
entity.

Some entities can carry the same exact path, because a later run can write that path
again. Then the reference MUST resolve to each of these entities. Each one is a
distinct entity, and the walk labels each one with its hash. An ambiguous hash prefix
MUST fail with a list of the candidate hashes and paths. An unmatched reference MUST
fail with a sample of the known file paths of the document.

A stored hash has the form `<scheme>:<digest>`, for example `sha256:<hex>`. A stored
hash with no colon is all digest. The hash tiers MUST obey these rules:

- An exact hash reference and a hash prefix MUST match the digest, with or without the scheme.
- A reference with a scheme MUST match only a hash with the same scheme.
- A hash prefix MUST have at least 6 characters of digest. The scheme does not count.
- Thus the scheme alone, for example `sha256` or `sha256:`, matches no file by hash.

The short hash of a tree, dot, or mermaid label MUST be the first 12 characters of the
digest, with no scheme. Thus a person can copy the label as a hash prefix.

#### Scenario: A path shared by two runs resolves to both entities

- **WHEN** `runs/run-001/step-de/output/results.csv` was written in run-001 and re-written with different bytes in run-002, and lineage is asked for that path
- **THEN** both file entities resolve, and the output renders one lineage per entity, each labeled with its content hash

#### Scenario: A unique hash prefix resolves; an ambiguous one fails with candidates

- **WHEN** lineage is asked for an 8-character prefix that matches the hash of exactly one entity
- **THEN** that entity resolves
- **AND** when the prefix matches two entities, the command fails with the two `(path, hash)` candidates, and it does not select one

#### Scenario: A bare hex prefix resolves with or without the scheme

- **GIVEN** a file entity whose hash is `sha256:<hex>`
- **WHEN** lineage is asked for the first 8 characters of `<hex>`, with no scheme, and then for the same 8 characters after `sha256:`
- **THEN** each reference resolves to that entity

#### Scenario: A bare full digest resolves

- **GIVEN** a file entity whose hash is `sha256:<hex>`
- **WHEN** lineage is asked for the full `<hex>`, with no scheme
- **THEN** that entity resolves

#### Scenario: The scheme alone matches no file

- **GIVEN** a document whose file hashes each start with `sha256:`
- **WHEN** lineage is asked for `sha256`, for `sha256:`, or for `sha256:` and 5 characters of a digest
- **THEN** no file resolves by hash, and the reference continues to the search tier

#### Scenario: A copied short hash resolves

- **GIVEN** a tree label that shows the short hash of a file entity
- **WHEN** lineage is asked for that short hash, and no other entity has a digest with the same 12 first characters
- **THEN** that entity resolves

#### Scenario: An unknown reference fails helpfully

- **WHEN** lineage is asked for a path/hash present nowhere in the document
- **THEN** the command fails and lists a sample of the file paths the document does contain

### Requirement: Backward lineage walks generation and usage edges transitively

The traversal SHALL read the stored document through the kernel's lineage read model
(`deriveLineageModel` from `@inflexa-ai/prov-kernel` — the shared interpretation of
the stored bytes; two drifted readers would show two different lineages for one
signed document) and walk it with the kernel's `computeLineage`; the cli owns only
reference resolution and rendering over that model. The walk SHALL go backward from
each resolved file entity: the entity's `wasGeneratedBy` activity (the command
generation authority, or the step for leaf files), then that activity's `used`
entities, recursing into each. Activity nodes SHALL carry the context a reader needs
to trust the answer: the command line and exit code for `inflexa:Command`, the tool
name for `inflexa:FileToolWrite`, and the owning step and run (via `wasInformedBy`
for commands — folded into the model at derivation; via the step activity's own
`inflexa:runId`/`inflexa:stepId` attributes otherwise). Cross-run chains SHALL fall
out of the shared `(path, hash)` entity space with no special handling: a
`source: "artifact"` read's entity IS the producing run's entity. An entity with no
recorded generation (staged data, cross-analysis reads) SHALL render as a terminal
input, and an activity with no recorded inputs SHALL render as "no recorded inputs"
— never as an implicit claim that no inputs existed.

Edges that attach through a STEP activity are STEP-GRAIN: a step's step-level reads
and its leaf-file generations connect through step membership — an honest upper
bound, not the per-file fact a command edge states. Renderings SHALL label
step-grain connections distinctly (the tree marks the activity `(step-grain)`), and
a step's empty-side claim SHALL be scoped to its own grain (e.g. "no step-grain
outputs") — command-attributed facts are never asserted absent by a step node.

#### Scenario: An intra-step chain walks A → file → B

- **WHEN** command A wrote `de_results.csv`, command B read it (`source: "own"`) and wrote `heatmap.png`, and lineage is asked for `heatmap.png`
- **THEN** the walk shows heatmap generated by B, B's inputs include `de_results.csv`, and recursing shows it generated by A with A's own inputs beneath

#### Scenario: A cross-run chain walks through the shared entity

- **WHEN** run-002's step read run-001's output (`source: "artifact"`) and produced a model file, and lineage is asked for the model file
- **THEN** the walk crosses into run-001: the prior file's node shows run-001's producing command and its inputs

#### Scenario: A leaf file terminates at its step, with step-grain inputs labeled

- **WHEN** a file has only the step-level generation edge (no producing command was recorded) and its step recorded step-level reads
- **THEN** its node shows the step as generator, labeled with the step and run ids and marked step-grain, and the step's step-level reads render beneath it under that marking — never presented as per-file facts

### Requirement: Forward lineage is the reversed walk

With `--forward`, the traversal SHALL walk from each resolved entity to the
activities that `used` it, then to the entities those activities generated,
recursing — answering "what was derived from this file?".

#### Scenario: Forward from a staged input reaches the outputs

- **WHEN** `/project/s1/counts.csv` was read by command A which wrote `de_results.csv`, later read by command B which wrote `heatmap.png`, and forward lineage is asked for `counts.csv`
- **THEN** the walk shows A among its readers, `de_results.csv` beneath A, B beneath that, and `heatmap.png` at the leaf

#### Scenario: A step-level reader surfaces only step-grain outputs

- **WHEN** the step-level registry also recorded the read (the deliberate step-scope redundancy) and forward lineage is asked for the input
- **THEN** the step appears among the readers marked step-grain, carrying only the step's own (leaf) generations — command outputs stay attributed to their commands — and a step with no leaf outputs renders "no step-grain outputs", never a global absence claim

### Requirement: The walk marks cycles and depth cutoffs instead of hiding them

The traversal SHALL keep a visited set and render a revisited entity as an explicit
reference marker rather than re-expanding it (a command that writes and re-reads one
path records `generates ∧ uses` on the same entity — a real cycle). A `--depth`
bound SHALL render an explicit truncation marker at the cutoff. The truncation set
comes from the kernel's walk, which reports the nodes it left unexpanded at the
bound; a node at the bound with nothing recorded beyond it SHALL stay unmarked — its
emptiness is genuine. "Unbounded" SHALL be backed by a
cli-imposed safety ceiling (500 file-level hops — about 1000 edges, since one
file→activity→file step is two edges) that truncates with the same marker rather
than exhausting the render stack on a pathological chain. One CLI `--depth` unit
SHALL mean one file-level hop (file → activity → file), regardless of how the
underlying walk counts edges. Nothing in any rendering SHALL make a truncated or
cyclic branch look like a completed one.

#### Scenario: A self-read cycle renders once

- **WHEN** one command both generated and used the same `(path, hash)` entity and lineage is asked for that path
- **THEN** the walk renders the entity once and marks the re-encounter as a reference, and the command terminates

#### Scenario: Depth bound is explicit

- **WHEN** lineage is asked with `--depth 1` on a chain three hops deep
- **THEN** the output ends the bounded branch with a truncation marker, not a clean leaf

#### Scenario: Depth counts file hops, not engine edges

- **WHEN** lineage is asked with `--depth 1` for a file produced by a command with recorded inputs
- **THEN** the walk shows the producing activity AND its input files (one full file-level hop) before truncating — the cutoff never lands mid-hop on the activity

### Requirement: Tree and JSON renderings expose the same walk

The command SHALL render `tree` (default) — one lineage per resolved entity, inputs
indented beneath their producing activity — and `json`: a flat graph
`{ roots, nodes, edges }` with nodes keyed by prefixed QName (e.g.
`inflexa:file-…`) carrying kind-specific fields (path/hash for files;
command/exitCode, tool, runId/stepId for activities) and edges in PROV semantics
(`wasGeneratedBy` entity→activity, `used` activity→entity) regardless of walk
direction. When several entities resolve from one reference, the JSON SHALL be one
merged graph whose `roots` lists every resolved entity, and a node SHALL be marked
`truncated` only when NO expansion of it was recorded anywhere in the walk.

A file-tool node of the JSON graph MUST carry `template` when its call rendered a template: the template reference, the label when the document has it, the method, the settings, the overrides, the environment match, and the snapshot digest when the template source has releases. A template can come from any template source.

#### Scenario: A rendered script names its template

- **GIVEN** a script that `run_template` rendered from `tpl-qc-eda@1.4.0`
- **WHEN** the lineage of the script is rendered as `json`
- **THEN** the file-tool node of the call carries `template` with `tpl-qc-eda@1.4.0`, its settings, and its overrides

#### Scenario: JSON is a flat, direction-independent graph

- **WHEN** the same file's lineage is rendered as `json` backward and forward
- **THEN** both emit `nodes` keyed by QName and `edges` in PROV semantics, differing only in `roots` and reachable subset — a script can re-derive either direction from the edges

### Requirement: A dot rendering exposes the same graph

The command SHALL render `dot`: a Graphviz `digraph` over the same flat graph the
`json` format exposes, as a pure text formatter with no new dependency (consumable
via `| dot -Tsvg`). Node ids SHALL be the prefixed QNames; labels SHALL carry the
tree's facts — path and short hash for files; command and exit code, tool, or
step-grain marking for activities — with `"` and `\` escaped. Files and activities
SHALL be visually distinct, truncated nodes SHALL be visibly marked (never rendered
as clean leaves), and edges SHALL be in PROV semantics (`wasGeneratedBy`
entity→activity, `used` activity→entity) regardless of walk direction.

#### Scenario: dot output is a pipeable digraph matching the JSON edges

- **WHEN** the same file's lineage is rendered as `dot` and as `json`
- **THEN** the dot output is a syntactically valid `digraph` whose edge set matches the JSON `edges` (same endpoints, PROV orientation), suitable for `dot -Tsvg`

#### Scenario: Truncation is visible in dot

- **WHEN** a `--depth`-bounded walk cuts a branch and the lineage is rendered as `dot`
- **THEN** the truncated node is visibly marked in the graph output, not rendered as an ordinary leaf

### Requirement: A mermaid rendering exposes the same graph

The command SHALL render `mermaid`: Mermaid `flowchart` source over the same
flat graph the `json` format exposes, as a pure text formatter with no new
dependency (the CLI emits SOURCE; the user renders it with any Mermaid
consumer). Node ids SHALL be a deterministic, grammar-safe transform of the
prefixed QNames (Mermaid ids cannot carry `:`), one-to-one so distinct records
never collide. Entities SHALL render as rounded nodes and activities as
rectangles (the PROV visual convention); labels SHALL carry the tree's facts —
path and short hash for files; command and exit code, tool, or step-grain
marking for activities — quoted and with Mermaid-significant characters escaped
so a command line containing quotes or punctuation still parses. Edges SHALL be
in PROV semantics regardless of walk direction, visually distinguishing the two
relations (`wasGeneratedBy` solid, `used` dotted), and the edge set SHALL equal
the `json` edge set.

#### Scenario: mermaid output is parseable flowchart source matching the JSON edges

- **WHEN** the same file's lineage is rendered as `mermaid` and as `json`
- **THEN** the mermaid output is a `flowchart` whose node ids are grammar-safe and whose edge set matches the JSON `edges` (same endpoints, PROV orientation)

#### Scenario: A shared intermediate is one node, not a repeated leaf

- **WHEN** a lineage whose tree repeats a shared file as `[already shown above]` is rendered as `mermaid`
- **THEN** that file appears as a single node with several edges, showing the true DAG shape

#### Scenario: Labels with Mermaid-significant characters are escaped

- **WHEN** an activity's command line contains a quote or parenthesis and the lineage is rendered as `mermaid`
- **THEN** the emitted label is quoted and escaped so the source still parses

### Requirement: An unmatched reference falls through to substring search

The resolution SHALL, when the exact-path, exact-hash, and hash-prefix probes
all miss, search the reference as a case-sensitive substring over exactly three
targets: recorded file paths (`inflexa:path` on entities), command lines
(`inflexa:command` on activities), and tool names (`inflexa:tool` on activities).
Content hashes SHALL NOT be substring-searched — hash addressing stays
exact-or-prefix. A single matched record SHALL resolve and be walked. Matches
that are all file entities carrying the SAME path SHALL collapse to that path's
entity set and walk like an exact-path multiplicity. Any other multiplicity —
several distinct paths, several activities, or a mix — SHALL fail with a
kind-tagged candidate listing (files as path with hash; activities as their
command or tool line with step and run), capped at 10 candidates with an
explicit "+ n more" tail.

When the substring search also finds nothing, the resolution SHALL make a
final EXACT-IDENTIFIER attempt against every entity and activity: a reference
equal to a record's full prefixed QName (e.g. `inflexa:input-7ai1j57nqx1l`) or
to its bare localpart (e.g. `input-7ai1j57nqx1l`) SHALL resolve to that record
(an entity walks as a file root; an activity as an activity root). Identifier
matching is EXACT, never substring — the token is the document's own address,
copied from the exported PROV.

No match at any tier SHALL fail with a known-paths sample that lists every
entity carrying an `inflexa:path`, regardless of its QName scheme (so a
document whose only pathed entities are inputs still orients the user).
Directory-style references SHALL receive no special semantics — they fail
through the same candidate or not-found messages as any other string.

#### Scenario: A unique filename fragment resolves

- **WHEN** lineage is asked for `heatmap` and exactly one recorded path contains it
- **THEN** that file's lineage renders exactly as if the full path had been given

#### Scenario: A command fragment roots the walk at the command

- **WHEN** lineage is asked for `plot.py` and it matches no path but exactly one recorded command line
- **THEN** the walk roots at that command activity

#### Scenario: An ambiguous fragment fails with kind-tagged candidates

- **WHEN** lineage is asked for `output` and several distinct recorded paths (or a path and a command) contain it
- **THEN** the command fails listing each candidate tagged by kind, capped with an explicit remainder count, and walks nothing

#### Scenario: A fragment matching one path written twice walks both entities

- **WHEN** the fragment's matches are all entities of one path recorded under two hashes
- **THEN** both entities resolve and render one lineage each, labeled by hash

#### Scenario: A QName identifier resolves the record it names

- **WHEN** lineage is asked for `input-7ai1j57nqx1l` (or `inflexa:input-7ai1j57nqx1l`) and no path/hash/substring tier matched it
- **THEN** the named input entity resolves and its lineage renders

#### Scenario: An exact path is never shadowed by the identifier tier

- **WHEN** lineage is asked for a reference that is an exact recorded path AND also happens to equal some record's localpart
- **THEN** it resolves as that path's file entity via the exact-path tier, never via the identifier tier

#### Scenario: A profile-only document still orients an unmatched reference

- **WHEN** lineage is asked for an unknown reference in a document whose only pathed entities are `input-*` (no `file-*` entities)
- **THEN** the not-found failure still lists the input paths as known files

### Requirement: Lineage can root at a command activity

When a reference resolves to a command activity, the traversal SHALL root the
walk there: backward, the tree renders the activity's own fact line (command
and exit code, or tool, with its step and run) as the root, with the files it
`used` beneath, each expanding transitively as a normal file node; forward, the
files it generated, likewise expanding. A `--depth` bound SHALL still count
file-level hops beneath the root. The JSON and dot renderings SHALL carry the
activity's QName among `roots` with no change of shape.

#### Scenario: Backward from a command shows what it consumed

- **WHEN** lineage is asked for a reference resolving to command B and walked backward
- **THEN** the tree roots at B's fact line with B's input files beneath, each carrying its own ancestry

#### Scenario: Forward from a command shows what it produced

- **WHEN** the same reference is walked with `--forward`
- **THEN** the tree roots at B's fact line with B's generated files beneath, each carrying its downstream readers

#### Scenario: JSON roots carry the activity

- **WHEN** an activity-rooted walk is rendered as `json`
- **THEN** `roots` contains the activity's QName and its node carries the usual command facts

### Requirement: Lineage output distinguishes recorded absence from attribution gaps

The lineage renderer SHALL word an empty input branch by what the record
actually claims, distinguishing three absence kinds: **by-design absence** — a
`inflexa:FileToolWrite` activity's empty input side renders as a positive
agent-authored claim, not a hedge; **recorded absence** — a `inflexa:Command`
activity's empty input side keeps the hedged "no recorded inputs" wording;
**attribution gap** — in a backward walk, an activity carrying
`inflexa:unresolvedScript` renders the unresolved script beneath the activity,
visually distinct from input files, and the tree output SHALL end with a note
counting the walk's distinct gap activities. The gap is a lost INPUT
attribution, so forward trees (which render outputs) SHALL NOT print it — the
JSON/dot/mermaid projections carry it in both directions. No note SHALL appear
when the rendered walk contains no gaps. The JSON projection SHALL expose the
same gap data (tree/JSON parity), and documents written before the attribute
existed SHALL render unchanged.

#### Scenario: Agent-authored file renders a positive no-inputs claim

- **WHEN** backward lineage reaches a `inflexa:FileToolWrite` activity with no used files
- **THEN** the empty branch reads as agent-authored, by-design absence (e.g. "agent-authored — no file inputs by design"), not "no recorded inputs"

#### Scenario: A command's empty input side stays hedged

- **WHEN** backward lineage reaches an `inflexa:Command` activity with no used files
- **THEN** the branch renders the hedged "no recorded inputs"

#### Scenario: An unresolved script renders inline and is counted

- **WHEN** a backward walk renders an activity carrying `inflexa:unresolvedScript: "scripts/de.R"`
- **THEN** the tree prints the unresolved script path beneath that activity, marked as unattributable rather than as an input file, and the output ends with a note counting the walk's attribution gaps

#### Scenario: No gaps, no note

- **WHEN** no activity in the rendered walk carries `inflexa:unresolvedScript`
- **THEN** the tree output carries no trailing gap note

#### Scenario: JSON exposes the same gap data

- **WHEN** `--format json` renders a walk containing an unresolved-script activity
- **THEN** that activity's node carries the unresolved-script field, and the dot/mermaid labels derived from the projection mark the gap

#### Scenario: Old documents render as today

- **WHEN** the walked document predates `inflexa:unresolvedScript`
- **THEN** the output is byte-identical to the prior rendering — hedged wordings for commands, no trailing note

### Requirement: The lineage walk runs in the local server after a recorder flush

`inflexa prov lineage` SHALL be a client of `GET {A}/provenance/lineage`, which carries the reference, the direction, the depth bound, and the format. The server SHALL validate each option, flush the in-memory appends of the provenance recorder into the stored chain, and then resolve and walk the reference. Thus a walk sees each event that the server recorded. A flush that fails SHALL NOT stop the walk, which then reads the last stored chain. An unmatched reference SHALL answer `not_found` with the known-paths sample, and an ambiguous one SHALL answer `conflict` with its candidates, so the command prints the same failure as the resolution defines.

#### Scenario: A walk sees a file that the server did not flush yet

- **GIVEN** a server whose recorder holds the generation of a file that it did not flush yet
- **WHEN** `inflexa prov lineage my-analysis <that file>` runs
- **THEN** the file resolves and its lineage renders

#### Scenario: A bad depth fails before the walk

- **WHEN** `inflexa prov lineage my-analysis results.csv --depth 0` runs
- **THEN** the server refuses the depth with `validation_error`, and the command exits non-zero

### Requirement: The lineage of a downloaded file names its source

A backward walk MUST show the source of each file that the document derives from a download: the URL, or the repository with its commit. The tree MUST render it as the line `downloaded from: <source>` below the file. A file with a source and no recorded generation MUST show that line in place of the terminal-input line. The JSON graph MUST hold the source as a node of the kind `download_source` with its `label`, and an edge `wasDerivedFrom` from the file to that node. The dot and the mermaid renderings MUST show the same node and the same edge. The walk of one file MUST NOT reach the source of another file of the same download. A forward walk MUST NOT show a source.

#### Scenario: A file that another analysis downloaded

- **GIVEN** a step that read a project file, which another analysis downloaded from `https://example.org/data/counts.csv`
- **WHEN** a person asks for the lineage of that file
- **THEN** the tree shows `downloaded from: https://example.org/data/counts.csv` below the file, and no terminal-input line

#### Scenario: A result of a downloaded file

- **GIVEN** one download of the file `a.csv` from a URL and the file `de.R` from a repository, and a command that read only `a.csv` and wrote `de.csv`
- **WHEN** a person asks for the lineage of `de.csv`
- **THEN** the walk shows the URL of `a.csv`, and does not show the repository

### Requirement: A file whose version is not known has no hash to find or to show

A stored hash with the scheme `unknown` names no bytes. Each label of a lineage and of a run summary MUST show `version not known` in place of the short hash. An exact hash and a hash prefix MUST NOT match such a file. The JSON of a lineage and of a run summary MUST give the stored hash with no change.

#### Scenario: A project file that a step read at once after its upload

- **GIVEN** a step that used the file `/project/s1/counts.csv` with the hash `unknown:run-0123456789/de`
- **WHEN** lineage is asked for `run-0123456789`, for the full hash, and for the path
- **THEN** the first two references find no file by hash
- **AND** the tree of the path shows `version not known` and no hash

# prov-kernel Specification

## Purpose
Define the Inflexa PROV dialect as a standalone package: the document model, the
deterministic identifier scheme, the chain-hash and signature integrity layer,
and the wire-format contract that independent producers implement against.

## Requirements

### Requirement: The kernel owns the dialect and nothing else

`@inflexa-ai/prov-kernel` MUST carry the Inflexa PROV dialect, and nothing
else. The dialect covers:

- the document model: the QName derivation, the statement builders, the unify
  options, and the injectable digest
- the core event union `ProvEvent` with its apply function `applyProvEvent`
- the chain-hash and Ed25519 signature primitives
- the signed-attestation schema
- the actor and ref value types that the events carry

The core union covers three families: the execution family, the lifecycle
family, and the session and report family. The event-to-statements mapping
determines the serialized document bytes. Thus the mapping is format, and the
kernel MUST own it for the core events. Core statements MUST be producible
only through `applyProvEvent`. The per-core-event statement builders stay off
the supported public surface, which closes the bypass path to a divergent
document.

(The `./*` subpath exports let a deep import reach module internals
— the boundary is the supported type surface, not runtime privacy.) The
package MUST NOT contain a recorder lifecycle (sink, flush, queue, CAS),
signer wiring, or a harness bridge, and it MUST NOT depend on
`@inflexa-ai/harness`. A host-specific extension event MUST stay outside the
core union, and it maps onto `appendLifecycleAction`, the QName derivations,
and tsprov interop. The layering rule is: the harness observes, the kernel
represents, hosts decide.

#### Scenario: A host without a harness produces a document

- **GIVEN** a process that depends on `@inflexa-ai/prov-kernel` alone
- **WHEN** it applies core events through `applyProvEvent` and serializes
  under `unified()` with `PROV_UNIFY_OPTIONS`
- **THEN** the result is a valid dialect document, with no harness import
  anywhere in the resolution graph

#### Scenario: The core switch produces the same statements in every host

- **GIVEN** two hosts that deliver the same core event sequence
- **WHEN** each host applies the sequence through `applyProvEvent` against
  `createProvDocumentModel()` and serializes under `unified()`
- **THEN** both documents hold the same statements under the same
  identifiers, and a re-delivered sequence dedupes instead of duplicating

#### Scenario: Extension events stay out of the kernel

- **GIVEN** a host that adds an observed event kind that only that host
  records
- **WHEN** it maps the event onto the extension surface, for example through
  the generic `appendLifecycleAction`
- **THEN** the kernel needs no change and no version bump

### Requirement: The session and report family is core format

The core union MUST carry nine session and report members: `session_created`,
`report_block_added`, `report_block_changed`, `report_block_removed`,
`report_block_moved`, `report_title_set`, `report_derivation_run`,
`report_previewed`, and `report_version_recorded`. Each member maps onto one
typed action activity in the lifecycle shape, with the act data as
attributes. Each member names the model that drove the act. The mapping
records the model agent, its delegation to the responsible agent, and its
association with the activity. The four block members MUST carry `blockKind`,
stamped as `inflexa:blockKind` on the action activity.

A `session_created` member of kind `report` mints the report entity. A
`session_created` member of kind `conversation` mints no entity, because a
conversation is the session alone. A `report_version_recorded` member mints
the version entity and its specialization of the report. The generation edge,
the attribution, and the specialization of a minted entity MUST land only on
the first declaration of that entity.

The statements MUST stay byte-identical to the historical host mapping of the
cli, under the same injected digest. `SPEC.md` MUST state the report
vocabulary, and the golden fixture MUST cover the nine members.

#### Scenario: A double emit adds no second generation edge

- **GIVEN** a document that received one `session_created` of kind `report`
  twice for one thread
- **WHEN** it serializes under `unified()` with `PROV_UNIFY_OPTIONS`
- **THEN** the report entity carries one generation edge and one attribution

#### Scenario: A version is a specialization of its report

- **GIVEN** a document with a `session_created` of kind `report` and a
  `report_version_recorded` for the same thread
- **WHEN** it serializes under `unified()`
- **THEN** the version entity carries exactly one `specializationOf` edge to
  the report entity, also when the version member arrived twice

#### Scenario: A block act names its kind

- **WHEN** `applyProvEvent` maps a `report_block_added` with `blockKind`
  `chart`
- **THEN** the action activity carries `inflexa:blockKind` with the value
  `chart`

#### Scenario: A late act mints the report entity lazily

- **GIVEN** a document that received a `report_block_added` and no
  `session_created`
- **WHEN** the arm maps the act
- **THEN** the report entity exists with no parent attribute, and the act
  holds a `used` edge to it

### Requirement: The file-written event names its generation authority

The `file_written` event MUST carry the file ref, the model id, and one
generation authority: `command`, `step`, or `call`. The `step` ref is
optional, and the `call` ref is optional. `applyProvEvent` MUST reject a
`step` generation with no step ref, and it MUST reject a `call` generation
with no call ref. The event replaces the removed `session_file_written`
event and the removed `file_tool` arm of `ProvCommandRef`. `ProvCommandRef`
keeps the `kind: "command"` discriminator literal for wire stability.

Each arm appends the file entity, the attribution, and the derivation. The
`command` arm appends no generation edge, because `command_executed` owns it.
The `step` arm draws the generation edge to the step activity. The `call`
arm appends a deterministic call activity, `inflexa:call-{callDigest}`, and
draws the generation edge to it. Every arm uses the shared
`gen-{fileDigest}` id, thus one file entity keeps exactly one generation
record.

The call digest mixes the invocation id with a scope disambiguator, because
an invocation id is unique per agent loop only. With a step ref, the scope
is `{runId}|{stepId}`. Without a step ref, the scope is the thread id, or
the empty string. The call activity keeps the type `inflexa:FileToolWrite`.
It carries `inflexa:tool`, `inflexa:invocationId`, and the optional
`inflexa:threadId`. It carries no formal time. The `call` arm associates the
call activity with the actor agent and with the model agent. Only the `call`
arm uses the model id of the event. With a step ref, the call activity is
`wasInformedBy` the step activity.

#### Scenario: A produced file draws no generation edge from the file event

- **WHEN** `applyProvEvent` maps a `file_written` with the `command`
  authority
- **THEN** the document holds the file entity, the attribution, and the
  derivation, and the generation edge comes from `command_executed` alone

#### Scenario: A leaf file is generated by its step

- **WHEN** `applyProvEvent` maps a `file_written` with the `step` authority
  and a step ref
- **THEN** the file entity carries one `wasGeneratedBy` edge to the step
  activity, under the `gen-{fileDigest}` id

#### Scenario: A call write mints a deterministic call activity

- **WHEN** `applyProvEvent` maps a `file_written` with the `call` authority
- **THEN** the document holds one `inflexa:FileToolWrite` call activity
  under `inflexa:call-{callDigest}`, associated with the actor agent and
  with the model agent
- **AND** the file's generation edge points to the call activity

#### Scenario: A re-emitted call write dedupes

- **WHEN** the same `call` event is applied twice and the document unifies
- **THEN** the document holds one call activity and one record set, because
  every call relation carries a deterministic id

#### Scenario: A step generation without a step ref is rejected

- **WHEN** `applyProvEvent` receives a `file_written` with the `step`
  authority and no step ref
- **THEN** the call throws, and no statement is appended

#### Scenario: A call generation without a call ref is rejected

- **WHEN** `applyProvEvent` receives a `file_written` with the `call`
  authority and no call ref
- **THEN** the call throws, and no statement is appended

### Requirement: Identifiers are deterministic and digest-parameterized

Every execution QName and every execution relation identifier SHALL derive
from content through one injected digest function, never from randomness or a
clock. The default digest SHALL be: SHA-256 of the UTF-8 identity string,
first 8 bytes, read big-endian, rendered in base36. Re-building the same
statements SHALL dedupe under `unified()`, and no execution relation SHALL be
anonymous (no `_:` identifier).

#### Scenario: Re-emission dedupes

- **GIVEN** a document that received one run's statements twice
- **WHEN** it serializes under `unified()` with `PROV_UNIFY_OPTIONS`
- **THEN** exactly one entity exists per file key, and exactly one generation
  edge exists under its deterministic relation id

#### Scenario: An injected digest re-keys the identifier space consistently

- **GIVEN** a document model constructed with a custom digest
- **WHEN** it derives file, command, and model-agent QNames
- **THEN** every digest-bearing QName differs from the default model's, and
  the same input always derives the same QName within one model

### Requirement: Integrity is a chain hash under an Ed25519 signature

The chain rule SHALL be `H_n = SHA-256(bytes(H_{n-1}) || bytes(json_n))`,
seeded with `SHA-256("")` when no previous hash exists. Signatures SHALL be
Ed25519 over the hex-decoded digest bytes, hex-encoded. The export attestation
SHALL be self-contained (payload digest, signature, and public JWK) and SHALL
validate under `attestationSchema`. The public JWK SHALL carry `kty` `OKP`,
`crv` `Ed25519`, and the base64url `x` key material, and members beyond the
three SHALL stay permitted, as JWK defines optional members. The attestation
was named the "sidecar" before version 0.4.0; the object's field names do not
carry the old name, thus existing artifacts verify unchanged. Provenance SHALL
never be written or exported unsigned — every signing failure surfaces as a
`ProvSigningError` on the err channel.

#### Scenario: A correct chain link verifies

- **GIVEN** a stored PROV-JSON, its previous chain hash, its chain hash, and
  a signature by the signer's key
- **WHEN** `verifyProvenance` recomputes the chain and checks the signature
- **THEN** the result is `valid`

#### Scenario: Tampering is detected

- **GIVEN** a payload modified after signing, or a wrong previous hash, or a
  signature over a different digest
- **WHEN** verification runs
- **THEN** the result is `tampered` with a human-readable detail

#### Scenario: An attestation round-trips

- **GIVEN** an attestation built by `buildAttestation` over a payload
- **WHEN** the attestation parses under `attestationSchema` and
  `verifyAttestation` runs against the same payload
- **THEN** the result is `valid`

#### Scenario: A JWK that is not an Ed25519 OKP key fails the schema

- **GIVEN** an attestation whose `publicKey` lacks `kty` `OKP`, `crv`
  `Ed25519`, or the base64url `x` key material
- **WHEN** the attestation parses under `attestationSchema`
- **THEN** the parse fails, and an attestation with the three members and
  further JWK members parses

### Requirement: The wire format is specified for independent implementation

`prov-kernel/SPEC.md` SHALL state the namespace, the digest definition, the QName
format per node kind, the relation-id schemes, the chain rule and its seed,
the signature scheme and encodings, the attestation shape, and the
last-write-wins unify semantics — derived from the code. It SHALL also state
the encoding of a number and the ids of the anonymous relations. A committed golden fixture SHALL pin
the serialized bytes of a fully deterministic document, so any conforming
producer can test against it.

#### Scenario: Drift fails the golden test

- **GIVEN** a change that alters a QName derivation, a relation id, an
  attribute name, or the unify policy
- **WHEN** the test suite runs
- **THEN** the golden fixture comparison fails until the fixture is
  regenerated on purpose and `SPEC.md` is updated in the same change

#### Scenario: Equal anonymous relations

- **GIVEN** a document to which a host appended one anonymous attribution two
  times, and one with another agent
- **WHEN** it serializes under `unified()` with `PROV_UNIFY_OPTIONS`
- **THEN** it holds one attribution for each agent, and each anonymous relation
  has its own blank-node id

### Requirement: The kernel owns the lineage read model

The kernel SHALL provide the one read-side interpretation of a stored dialect
document. `deriveLineageModel(provJson)` SHALL take the exact stored PROV-JSON
string, unify it under `PROV_UNIFY_OPTIONS`, and return a
`{ nodes, edges }` model: typed, presentation-free nodes (`analysis`, `input`,
`file`, `report`, and `report_version` entities, `activity` nodes with the kinds `run`/`step`/`command`/
`file_tool`/`action`, and `agent` nodes with the kinds
`system`/`user`/`model`) and edges for exactly the seven relation kinds
`used`, `generated`, `informed`, `derived`, `attributed`, `associated`, and
`invalidated`. An activity typed `inflexa:FileToolWrite` classifies as a
`file_tool` activity, for a call activity and for a legacy shape alike. A
`call-` prefixed QName with no type also classifies as `file_tool`. The
activity node surfaces `invocationId` when the activity carries one. An edge
SHALL point in the PROV assertion orientation (formal
argument 0 to formal argument 1) and SHALL carry a deterministic id: the
relation's dialect id when one exists, else the value-derived fallback
`{kind}:{from}->{to}`. Two derivations with the same ends SHALL give one
`derived` edge with the id of the last one, because the kernel 0.12.0 gave the
derivation of a file from its source an id without the source. Two relations of
each other kind with different ids SHALL give two edges. A relation endpoint the document never declares SHALL
synthesize a minimal node from its QName; a statement kind outside the seven
SHALL be skipped; bytes that do not parse or unify SHALL return
`err({ type: "prov_corrupt" })`. `computeLineage(model, roots, options)` SHALL
traverse ONLY the `generated` and `used` edges, and the `derived` edge from a file
to the source of its download, forward or backward, with a
file-hop `depth` bound of `2n` edges from a file root and `2n - 1` from an
activity root, so a truncation lands on a file node, and SHALL return the
reached sub-model plus `truncated`: the QNames of the in-scope nodes with at
least one qualifying edge the depth bound left unexpanded, computed in the
same single traversal and equivalent to diffing the walk against the same
walk one file hop wider. A node at the bound with nothing beyond it SHALL NOT
be truncated. `computeReachable(model, roots, options)` SHALL return the
unbounded reachability closure of the roots as a reached sub-model: every
edge kind traverses by default, `edgeKinds` narrows the set, direction is
`forward`, `backward`, or `both`, and `both` SHALL be the union of the
backward and forward closures from the same roots — not undirected
connectivity. `findFileEntity(model, key)` SHALL return the file entity for a
`(path, hash)` key.

#### Scenario: The golden document derives into the shared model

- **GIVEN** the committed golden fixture bytes
- **WHEN** `deriveLineageModel` runs
- **THEN** every declared element is a typed node, every undeclared relation
  endpoint is a synthesized minimal node, and each execution relation keys its
  edge by its deterministic dialect id

#### Scenario: Two relations with the same ends

- **GIVEN** a document with two attributions that have the same ends and different
  ids
- **WHEN** `deriveLineageModel` runs
- **THEN** the model has two edges, each one with its own id

#### Scenario: Tolerance for anonymous and unknown statements

- **GIVEN** a document with an anonymous lifecycle relation and a statement
  kind outside the seven
- **WHEN** `deriveLineageModel` runs
- **THEN** the anonymous relation gets the value-derived fallback id, and the
  unknown statement kind is skipped with no error

#### Scenario: A call activity classifies as a file-tool activity

- **GIVEN** a document with one call activity and one legacy
  `inflexa:FileToolWrite` action activity
- **WHEN** `deriveLineageModel` runs
- **THEN** both nodes carry the activity kind `file_tool`, and the call node
  carries its `invocationId`

#### Scenario: The walk traverses only generation and usage

- **GIVEN** a derived model of a produced file
- **WHEN** `computeLineage` walks backward from the file
- **THEN** the result holds the file-to-command-to-input chain, and the
  analysis entity, the run spine, and the agents stay out

#### Scenario: Depth counts file hops and truncates on a file node

- **GIVEN** a chain of two commands between three files
- **WHEN** `computeLineage` walks backward from the last file with depth 1
- **THEN** the result ends at the intermediate file, and the earlier command
  and its inputs stay out

#### Scenario: The walk reports its own truncation

- **GIVEN** a chain of two commands between three files
- **WHEN** `computeLineage` walks backward from the last file with depth 1
- **THEN** `truncated` holds exactly the intermediate file — the node whose
  producer lies beyond the bound — and a bound node with nothing beyond it,
  or an unbounded walk, reports no truncation

#### Scenario: The reachability closure serves a highlight consumer

- **GIVEN** a derived model and one produced file
- **WHEN** `computeReachable` runs with direction `both` and the default edge
  kinds
- **THEN** the reached sub-model holds the file itself, its producing command
  and the run spine, the agents via association and attribution, and the
  analysis via derivation, while a sibling command's exclusive output stays
  out

#### Scenario: A report entity types as a report

- **GIVEN** a document with a report entity and a version entity
- **WHEN** `deriveLineageModel` runs
- **THEN** the report node carries the kind `report`, the version node
  carries the kind `report_version`, and `findFileEntity` returns neither

### Requirement: The kernel loads in browser and server runtimes

Every module in the package SHALL resolve with no `node:`-prefixed import,
so a browser bundler can bundle the barrel and every subpath. The default
digest SHALL compute SHA-256 with the synchronous implementation from the
audited `@noble/hashes` package, byte-identical to `createHash("sha256")`
from `node:crypto`. The default action-id minter and the signature
primitives SHALL reach the Web Crypto API through `globalThis.crypto`. A
guard test SHALL read the built `dist/*.js` modules and fail when a module
names a `node:`-prefixed specifier.

#### Scenario: A browser bundler resolves the package

- **GIVEN** a browser application that imports the package barrel
- **WHEN** the bundler resolves the import graph of `dist/`
- **THEN** no `node:`-prefixed specifier appears, and the bundle builds

#### Scenario: The noble-backed digest matches node:crypto

- **GIVEN** the empty input, an ascii string, a multi-byte UTF-8 string,
  each block boundary, and an input above 1KiB
- **WHEN** the `@noble/hashes` SHA-256 and `createHash("sha256")` digest
  the same input
- **THEN** the two digests are byte-identical, and `defaultProvDigest`
  derives the same base36 fold as before

#### Scenario: A node-only import fails the suite

- **GIVEN** a change that adds a `node:`-prefixed import to a module in
  `src/`
- **WHEN** the build emits `dist/` and the test suite runs
- **THEN** the browser-safety guard fails before the package publishes

### Requirement: The plan approval is core format

The core union MUST carry the member `plan_approved`. Its payload is the approval ref: the thread id, the plan id, the run id that the approval started, and `approvedAtMs`, the epoch time of the approval in milliseconds. The member names no model, because a person approves and no model drives the act.

The mapping MUST append these statements:

- one action activity of the type `inflexa:ApprovePlan`, with a minted action id
- the start time and the end time of the activity, both from `approvedAtMs` and not from the model clock
- the attributes `inflexa:threadId`, `inflexa:planId`, and `inflexa:runId` on the activity
- an anonymous `wasAssociatedWith` from the activity to the actor agent
- a `wasInformedBy` from the run activity of the run id to the approval activity, with the id `inflexa:informed-approval-{runId}`

The time comes from the payload, because a host can deliver the approval after the `run_started` of its run. The approval time is read before the launch, thus the document places the approval before the start of the run.

`SPEC.md` MUST state the member, and the golden fixture MUST cover it.

#### Scenario: An approval names its plan, its run, and its person

- **WHEN** `applyProvEvent` maps a `plan_approved` with a user actor, plan `pln-0000000a`, and run `r1`
- **THEN** the document holds an `inflexa:ApprovePlan` activity with the plan id, the run id, and the thread id
- **AND** the activity is associated with the user agent, and with no model agent

#### Scenario: The approval comes before the run start

- **GIVEN** a `plan_approved` for run `r1` at `approvedAtMs` 1000, and a `run_started` for `r1` at `startedAtMs` 2000
- **WHEN** the two events reach the document in the order `run_started`, then `plan_approved`
- **THEN** the approval activity has the start time of 1000, and the run activity has the start time of 2000
- **AND** a `wasInformedBy` edge goes from the run activity to the approval activity

### Requirement: A script run is core format

The core union MUST carry a `script_run` member with the model id and a
script run ref. `applyProvEvent` MUST append one activity,
`inflexa:script-{scriptDigest}`, with the digest of
`{threadId}|{invocationId}`. The activity MUST carry the type
`inflexa:ScriptRun` and no formal time. It MUST be associated with the actor
agent and with the model agent.

#### Scenario: A re-emission merges

- **WHEN** `applyProvEvent` maps the same `script_run` two times
- **THEN** the unified document equals the document of one mapping

### Requirement: A script run chains its files

The script run activity MUST have a `used` edge to the saved script and to each
file that the script read. Each file that the script wrote MUST get its entity,
with the producer `script`, and its generation edge to the activity under the
shared `gen-{fileDigest}` id. The lineage read model MUST classify the activity
as a `script` activity.

#### Scenario: A derived file chains to the table that its script read

- **GIVEN** a `script_run` that read `runs/r1/s1/output/de.csv` and wrote
  `conversation-sessions/t-1/derived/top.csv`
- **WHEN** a lineage walk goes backward from the derived file
- **THEN** the walk reaches the script run activity through the generation
  edge, and the table through the `used` edge

### Requirement: A download is core format

The core union MUST carry a `files_downloaded` member with the model id and a download ref: the invocation id, the optional thread id, and each file with its path, hash, size, and source. `applyProvEvent` MUST append one activity, `inflexa:download-{downloadDigest}`, with the digest of `{threadId}|{invocationId}`, the type `inflexa:Download`, and no formal time. It MUST be associated with the actor agent and with the model agent. The core union MUST NOT carry `repository_cloned`.

#### Scenario: A re-emission merges

- **WHEN** `applyProvEvent` maps the same `files_downloaded` two times
- **THEN** the unified document equals the document of one mapping

### Requirement: A downloaded file chains to its source

The source of a file MUST be a URL, a URL of a GEO accession, a URL of a curated dataset with its version, or a repository with its host and commit. A repository MUST map to the entity `inflexa:commit-{commitDigest}`, and each other source to an entity `inflexa:source-{sourceDigest}` with the type `inflexa:DownloadSource`. Each source entity MUST carry a `prov:label` that names the source. The activity MUST have no edge to a source, because one download can have many sources. Each file MUST get its entity with the producer `download`, its generation edge to the activity under the shared `gen-{fileDigest}` id, and a derivation from its source with the id `inflexa:deriv-source-{fileDigest}-{digest(sourceKey)}`. The `sourceKey` MUST be the QName of the source, and for a repository that QName, `|`, and the path of the file in the repository. Thus two sources of one file give two derivations, and one source gives one. Two different sources MUST NOT give one entity. The digest of a source joins its fields with `|`, thus the kernel MUST refuse the event when a field before the last one is empty or holds a `|`. The derivation of a file of a repository MUST carry the path of the file in the repository. The kernel MUST record no time of a download: the ledger of the host holds it. A lineage walk MUST also go over the derivation of a file from its source, and over no other derivation.

#### Scenario: Two files of one Series

- **GIVEN** a `files_downloaded` with two files of `GSE1`, each with its own URL
- **WHEN** a lineage walk goes backward from one file
- **THEN** the walk reaches the download activity, and the source entity with the URL of that file and the accession `GSE1`
- **AND** the walk does not reach the source of the other file

#### Scenario: A file of a repository

- **WHEN** `applyProvEvent` maps a file of `acme/pipelines` at `0a1b2c`
- **THEN** the file derives from the commit entity of `acme/pipelines` at `0a1b2c`, and the label of that entity names the repository and the commit

#### Scenario: One file with two sources

- **GIVEN** two `files_downloaded` that write one path with one hash, each from its own URL
- **WHEN** the document serializes under `unified()`
- **THEN** it holds one entity of the file and two derivations, and each derivation has one source

#### Scenario: A field with the separator of the digest

- **GIVEN** a dataset with the name `a|b`, or with an empty name
- **WHEN** `applyProvEventDelta` maps its download
- **THEN** it gives `prov_apply_failed`

#### Scenario: One file from two paths of one commit

- **GIVEN** two `files_downloaded` that write one path with one hash, from two paths of one commit
- **WHEN** the document serializes under `unified()`
- **THEN** it holds two derivations from the entity of the commit, and each one has one path

### Requirement: An input can name the source of its download

An `input_used` event MUST take an optional `download` with the source of the file. The mapping MUST then append the source entity and the derivation of the file from it, with the identifiers that a `files_downloaded` of the same file gives.

#### Scenario: A step of an analysis that did not ask for the download

- **GIVEN** a document with no `files_downloaded`
- **WHEN** a step reads `/project/s1/downloads/ftp.ensembl.org/x.fa.gz` with the source `https://ftp.ensembl.org/x.fa.gz`
- **THEN** a lineage walk backward from the step reaches a node whose label is that URL

#### Scenario: The download and the read are in one document

- **WHEN** a document gets the `files_downloaded` of a file and then the `input_used` of the same file with the same source
- **THEN** the document holds one source entity and one derivation from it

#### Scenario: A read after a download that the kernel 0.12.0 recorded

- **GIVEN** the document that the kernel 0.12.0 stored, with the download of a file
- **WHEN** a later kernel loads it and maps an `input_used` of that file with the same source
- **THEN** the lineage model has one edge from the file to the source, with the id
  of the derivation that the later kernel wrote

### Requirement: A snapshot and a tail give the bytes of the whole history

A document that is serialized under `unified()` with `PROV_UNIFY_OPTIONS`,
loaded, and then continued SHALL serialize to the same bytes as a document that
received all the statements with no load between them. This SHALL hold at each
point of the history, also for a document with anonymous relations.

#### Scenario: The golden history is cut at each point

- **GIVEN** the history of the golden document
- **WHEN** a snapshot is taken after any number of its events, and the other
  events are appended to the loaded snapshot
- **THEN** the serialized document equals the golden fixture byte-for-byte

### Requirement: A stored document of an earlier serializer stays readable

A document that the kernel stored with tsprov 0.6.0 SHALL load, SHALL verify
against its stored chain hash and signature, and SHALL give the lineage model
that the kernel derived from it with tsprov 0.6.0, with each size, duration, and
exit code. The kernel SHALL NOT rewrite a stored text to verify it.

A document that the kernel 0.12.0 stored SHALL load, and its lineage model SHALL
give each input that it records and the email of each user agent that has one.
No later kernel writes the two.

#### Scenario: A signed document of tsprov 0.6.0

- **GIVEN** the text, the chain hash, the signature, and the lineage model that
  the kernel produced with tsprov 0.6.0
- **WHEN** the kernel verifies, loads, and derives the text
- **THEN** the verification is `valid`, and the lineage model equals the stored
  one

#### Scenario: A document of tsprov 0.6.0 is loaded and written

- **GIVEN** the text that the kernel stored with tsprov 0.6.0 for the golden
  history
- **WHEN** the kernel loads it and serializes it
- **THEN** the result equals the document that the kernel 0.12.0 wrote for that
  history, byte-for-byte

#### Scenario: A document with an input and an email

- **GIVEN** the document that the kernel 0.12.0 stored, with an input that a user
  added and removed, and with the email of that user
- **WHEN** the kernel derives the lineage model
- **THEN** the model has the input node with its path, and the user agent with its
  email

### Requirement: The PHI audit does not depend on the serializer version

`auditProvPhi` SHALL give equal findings for one history in the form of tsprov
0.6.0 and in the form of tsprov 0.7.0. It SHALL accept an array of records below
one id, and SHALL inspect each different record. It SHALL skip a literal only
when its type is `xsd:int`, `xsd:long`, `xsd:integer`, or `xsd:double` and its
full text is the lexical form of a number, with `INF`, `-INF`, and `NaN` for
`xsd:double` only. It SHALL inspect each other text, for each type.
`deidentifyProvDocument` SHALL rewrite the two forms.

#### Scenario: A digit pattern on the two forms

- **GIVEN** the stored document of tsprov 0.6.0, and the document that the kernel
  0.12.0 wrote for the same history
- **WHEN** the audit runs on each with the forbidden pattern `^[0-9]+$`
- **THEN** the findings are equal, and only the argument `42` matches. No size,
  duration, or exit code matches

#### Scenario: Digits in a plain string

- **GIVEN** a record with an attribute that is the plain string `123456`
- **WHEN** the audit runs with the forbidden pattern `^[0-9]+$`
- **THEN** it gives a `forbidden_pattern` finding

#### Scenario: A numeric type on a text that is not a number

- **GIVEN** a literal with the type `xsd:int` and the text `alice@example.org`
- **WHEN** the audit runs
- **THEN** it gives an `email_address` finding

### Requirement: A person has only an opaque id

The `user` actor SHALL have the member `id` and no other fact of the person. The
statements of an event SHALL declare the agent of a person with `prov:type` only.
The core union SHALL have no event with a member for an email or a name of a
person. The host MUST give an id that is not personal data.

The QName of the agent SHALL be `inflexa:agent-user-{id}` for an id that has only
characters of `[A-Za-z0-9_-]`. For each other id it SHALL be
`inflexa:agent-user-{safe}.{digest(id)}`, where `safe` is the id with `_` in place of
each other character. Two ids SHALL NOT give one agent. The PHI audit SHALL examine
the name of the agent, and also the name without the dot and the digest.

#### Scenario: The agent of a person

- **WHEN** `applyProvEvent` maps an event with the actor `{ kind: "user", id: "u-42" }`
- **THEN** the agent `inflexa:agent-user-u-42` has `prov:type` `prov:Person`, and
  no other attribute

#### Scenario: Two ids that differ in a replaced character

- **WHEN** `applyProvEvent` maps an event of the person `auth0|a.b`, and an event of
  the person `auth0_a_b`
- **THEN** the document has two agents, and the second one is
  `inflexa:agent-user-auth0_a_b`

#### Scenario: An id that is equal to the name of another person

- **WHEN** `applyProvEvent` maps an event of a person whose id is the text after
  `inflexa:agent-user-` in the QName of `auth0|a.b`
- **THEN** the two persons have two agents

#### Scenario: A pattern of the caller for a whole id

- **GIVEN** the person `ward|0042`
- **WHEN** the PHI audit runs with the forbidden pattern `^ward_[0-9]{4}$`
- **THEN** it gives one `forbidden_pattern` finding

#### Scenario: An opaque id with a hyphen

- **GIVEN** the person `acme_site_uk-12`
- **WHEN** the PHI audit runs on the document
- **THEN** it gives no finding

#### Scenario: An email as the id of a person

- **GIVEN** a host that gives `researcher@hospital.org` as the id of a person
- **WHEN** the PHI audit runs on the document
- **THEN** it gives one `agent_identifier_leak` finding

#### Scenario: The type of the actor

- **WHEN** a host gives an `email` to a `user` actor
- **THEN** the type check refuses it

### Requirement: The core union has no event for an input

The core union SHALL NOT have `input_added` or `input_removed`. The read of a file
is an `input_used` event, and no list of inputs exists.

#### Scenario: An event of an earlier kernel

- **WHEN** `applyProvEvent` receives an event with the type `input_added`
- **THEN** the call throws, and no statement is appended

### Requirement: The text of the arguments keeps each vector

`inflexa:args` SHALL be POSIX shell text of the argument vector: the text of each
element, with one space between two elements. An element that is not empty and has
only the characters `A-Z a-z 0-9 _ @ % + = : , . / -` SHALL be its own text. Each
other element SHALL be in single quotes, with each single quote in it as `'\''`.
An empty vector SHALL give no attribute. Two vectors SHALL NOT give one text.

#### Scenario: A space in an element

- **WHEN** `applyProvEvent` maps the vectors `["A B"]` and `["A", "B"]`
- **THEN** `inflexa:args` is `'A B'` for the first one, and `A B` for the second one

#### Scenario: A plain vector

- **WHEN** `applyProvEvent` maps the vector `["--fdr", "0.05"]`
- **THEN** `inflexa:args` is `--fdr 0.05`, the text that the kernel 0.12.0 gave

#### Scenario: A shell reads the text

- **GIVEN** a vector with an empty element, a single quote, a line break, `$HOME`, and `*`
- **WHEN** a POSIX shell parses its text
- **THEN** the shell gives the elements of the vector

### Requirement: The quotes of the arguments hide nothing from the PHI audit

`auditProvPhi` SHALL run each rule and each pattern of the caller on three forms of
`inflexa:args`: its text, its elements with one space between them and no quotes,
and each element alone. A rule SHALL give one finding when one of them matches.

#### Scenario: A label and a value with a space

- **GIVEN** a command with the arguments `["--phone", "+1 555 123 4567"]`
- **WHEN** the audit runs
- **THEN** it gives one `phone_identifier` finding on `inflexa:args`

#### Scenario: A label and its value are two elements

- **GIVEN** a command with the arguments `["--mrn", "12345"]`
- **WHEN** the audit runs
- **THEN** it gives one `mrn_identifier` finding on `inflexa:args`

#### Scenario: A pattern for a whole value

- **GIVEN** a command with the arguments `["--subject", "884120"]`
- **WHEN** the audit runs with the forbidden pattern `^[0-9]{6}$`
- **THEN** it gives one `forbidden_pattern` finding on `inflexa:args`

#### Scenario: A pattern with a quote

- **GIVEN** a command with the argument `Mrs O'Hara`
- **WHEN** the audit runs with the forbidden pattern `O'Hara`
- **THEN** it gives one `forbidden_pattern` finding on `inflexa:args`

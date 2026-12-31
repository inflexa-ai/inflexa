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
attributes. Each member names the model that drove the act, and a
`session_created` that a person opened names none. The mapping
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

#### Scenario: A person opens a session

- **WHEN** `applyProvEvent` maps a `session_created` with no model
- **THEN** the action has one association, with the agent of the person, and the
  document has no model agent

### Requirement: An act names the model that answered

The model of each event of an agent MUST be the model that answered. An event MAY carry
`askedModel`, the model that the request asked for. The activity MUST carry
`inflexa:askedModel` only when the recorded answers show that a model answered in place of
another one. A
`step_completed` MAY list more than one asked model, because a step can go on after a
change of the configured model. The activity MUST then carry each of them or none, and a
reader of the lineage MUST get each of them.

A `null` model says that nobody recorded which model answered. The activity MUST then carry
`inflexa:modelRecorded` with the value `false`, and the document MUST name no model for the
act. An answer with no recorded model MUST NOT count as the answer of another model. The
list of a `step_completed` can hold `null` beside the models that are known. An event with no `askedModel` and no `null` MUST give the bytes that it gave before.

#### Scenario: Another model answered

- **WHEN** `applyProvEvent` maps an act with the model `vendor/small` and the asked model
  `vendor/large`
- **THEN** the activity is associated with the agent of `vendor/small`, and it carries
  `inflexa:askedModel` with the value `vendor/large`

#### Scenario: Nobody recorded the model

- **WHEN** `applyProvEvent` maps an act with the model `null`
- **THEN** the activity carries `inflexa:modelRecorded` with the value `false`, its one
  association is the one with the actor, and the document has no model agent
- **AND** the document is the same when the event names an asked model

#### Scenario: A step with two asked models

- **WHEN** a `step_completed` with the asked models `vendor/large` and `vendor/huge` lists
  the model `vendor/large`
- **THEN** the step carries the two asked models, because `vendor/huge` did not answer

#### Scenario: A step that goes on after a change of the model

- **WHEN** two `step_completed` of one step name different asked models, and another model
  answered each time
- **THEN** the step carries the two asked models, and the activity node has the two

#### Scenario: A step with a reply of a lost model

- **WHEN** a `step_completed` lists `null` and two models
- **THEN** the step is associated with the agents of the two models, and it carries
  `inflexa:modelRecorded` with the value `false`

#### Scenario: A reader of the lineage

- **WHEN** `deriveLineageModel` reads a document with one of the two attributes
- **THEN** the activity node has `askedModels`, or `modelRecorded` with the value `false`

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
record. A file with an identity and an act with a key are the exceptions: refer to "The generation of a file names its activity".

The call digest mixes the invocation id with a scope disambiguator, because
an invocation id is unique per agent loop only. With a step ref, the scope
is `{runId}|{stepId}`. Without a step ref, the scope is the thread id, or
the empty string. The call activity keeps the type `inflexa:FileToolWrite`.
It carries `inflexa:tool`, `inflexa:invocationId`, and the optional
`inflexa:threadId`. It carries a start time only when the call has one. The `call` arm associates the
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
`file_tool`/`script`/`action`, and `agent` nodes with the kinds
`system`/`user`/`model`) and edges for exactly the seven relation kinds
`used`, `generated`, `informed`, `derived`, `attributed`, `associated`, and
`invalidated`. A file node SHALL carry `identity`, with
the analysis, the run, and the version of its record, when the name of the file comes
from an identity, and no other node SHALL carry it. An activity typed `inflexa:FileToolWrite` classifies as a
`file_tool` activity, for a call activity and for a legacy shape alike. A
`call-` prefixed QName with another type, for example `inflexa:FileToolRead`, or
with no type also classifies as `file_tool`. The
activity node surfaces `invocationId` when the activity carries one. A node of an analysis, of a file, and of an
activity SHALL carry `leftOut` with the keys of its `inflexa:leftOut`, when its record has
one, because an absent text is not the same as no text. A command node SHALL carry `programs`
with the names of its `inflexa:program`, sorted: an empty list for the status `none`, and
`unknown` for the status `unknown`. With no such attribute, the node SHALL have no `programs`.
An edge SHALL carry `role` with the `prov:role` of its relation, when the relation has one. An edge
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
connectivity. `findFileEntity(model, key)` SHALL return the file entity of a key.
For a key with an identity it SHALL compare the path, the analysis, and the version, and
it SHALL give only a file with an identity. For each other key it SHALL compare the path
and the hash.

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

#### Scenario: A command names its programs and its script

- **GIVEN** a document with a command that ran `sh` and `samtools`, and read its script and a
  table, each with an identity
- **WHEN** `deriveLineageModel` runs
- **THEN** the command node has `programs` with `samtools` and `sh`, the edge to the script has
  the role `script`, and the edge to the table has no role

#### Scenario: No program ran

- **GIVEN** a document with a command whose only `inflexa:program` is `none`
- **WHEN** `deriveLineageModel` runs
- **THEN** the command node has `programs` with an empty list

#### Scenario: The host did not see the programs

- **GIVEN** a document with a command whose only `inflexa:program` is `unknown`
- **WHEN** `deriveLineageModel` runs
- **THEN** the command node has `programs` with the value `unknown`, and not a list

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

#### Scenario: A path held two files

- **GIVEN** a document with two files of one path, one with the version `sha256:01`
  and one with no version
- **WHEN** `findFileEntity` gets the path with the identity that has no version
- **THEN** it gives the second file, and the hash of the second file finds it also

#### Scenario: A file that its hash names

- **GIVEN** a document with a file that has a path, a hash, and an analysis, and no identity
- **WHEN** `findFileEntity` gets an identity with this path and this analysis
- **THEN** it gives no file

#### Scenario: Two calls wrote one file

- **GIVEN** a file with two generations, each by a call with its own key
- **WHEN** `computeLineage` walks backward from the file
- **THEN** the walk reaches the two calls

#### Scenario: The settings of a template are left out

- **GIVEN** a delta of a call that rendered a template, with a filter that leaves out the settings
- **WHEN** `deriveLineageModel` runs
- **THEN** the call node has no settings, and its `leftOut` has `inflexa:templateSettings`

#### Scenario: The label of a template is left out

- **GIVEN** a delta of a call that rendered `custom/my-de@1`, with a filter that leaves out the label
- **WHEN** `deriveLineageModel` runs
- **THEN** the call node has the template `custom/my-de@1` with its settings, its overrides, and its
  method, it has no label, and its `leftOut` has `inflexa:templateLabel`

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
`{threadId}|{invocationId}`, or of the key of the call. The activity MUST carry the type
`inflexa:ScriptRun`, and a start time only when the ref has one. It MUST be associated with the actor
agent and with the model agent.

#### Scenario: A re-emission merges

- **WHEN** `applyProvEvent` maps the same `script_run` two times
- **THEN** the unified document equals the document of one mapping

### Requirement: A script run chains its files

The script run activity MUST have a `used` edge to the saved script and to each
file that the script read. Each file that the script wrote MUST get its entity,
with the producer `script`, and its generation edge to the activity under the
shared `gen-{fileDigest}` id, or under the id that names the activity. The lineage read model MUST classify the activity
as a `script` activity.

#### Scenario: A derived file chains to the table that its script read

- **GIVEN** a `script_run` that read `runs/r1/s1/output/de.csv` and wrote
  `conversation-sessions/t-1/derived/top.csv`
- **WHEN** a lineage walk goes backward from the derived file
- **THEN** the walk reaches the script run activity through the generation
  edge, and the table through the `used` edge

### Requirement: A download is core format

The core union MUST carry a `files_downloaded` member with the model id and a download ref: the invocation id, the optional thread id, the optional step that asked, and each file with its key, size, and source. `applyProvEvent` MUST append one activity, `inflexa:download-{downloadDigest}`, with the digest of `{threadId}|{invocationId}` or of the key of the call, the type `inflexa:Download`, and a start time only when the ref has one. With a step and no key, the digest MUST be of `{runId}|{stepId}|{invocationId}`. With a step, the activity MUST be `wasInformedBy` the step activity, with the id `inflexa:informed-download-{downloadDigest}`. It MUST be associated with the actor agent and with the model agent. The core union MUST NOT carry `repository_cloned`.

#### Scenario: A re-emission merges

- **WHEN** `applyProvEvent` maps the same `files_downloaded` two times
- **THEN** the unified document equals the document of one mapping

#### Scenario: The agent of a step asks for a file

- **WHEN** `applyProvEvent` maps a `files_downloaded` with a step
- **THEN** the download activity is informed by the activity of the step

#### Scenario: Two steps with one call id

- **WHEN** a `files_downloaded` of each of two steps has the same call id and no key
- **THEN** the document has two download activities

### Requirement: A downloaded file chains to its source

The source of a file MUST be a URL, a URL of a GEO accession, a URL of a curated dataset with its version, or a repository with its host and commit. A repository MUST map to the entity `inflexa:commit-{commitDigest}`, and each other source to an entity with the type `inflexa:DownloadSource`. For a file with an identity, the name of that entity MUST be `inflexa:source-{fileDigest}`. For each other file it MUST be `inflexa:source-{sourceDigest}`, with the address in the digest. Each source entity MUST carry a `prov:label` that names the source. The activity MUST have no edge to a source, because one download can have many sources. Each file MUST get its entity with the producer `download`, its generation edge to the activity under the shared `gen-{fileDigest}` id or under the id that names the activity, and a derivation from its source. The id of the derivation MUST be `inflexa:deriv-source-{fileDigest}` for a file with an identity and a source that is no repository, and `inflexa:deriv-source-{fileDigest}-{digest(sourceKey)}` for each other one. The `sourceKey` MUST be the QName of the source, and for a repository that QName, `|`, and the path of the file in the repository. Thus two sources of one file with no identity give two derivations, and one source gives one. Two different sources of a file with no identity MUST NOT give one entity. The digest of a source joins its fields with `|`, thus the kernel MUST refuse the event when a field before the last one is empty or holds a `|`. The derivation of a file of a repository MUST carry the path of the file in the repository. The kernel MUST NOT read a clock for a download. A lineage walk MUST also go over the derivation of a file from its source, and over no other derivation.

#### Scenario: Two files of one Series

- **GIVEN** a `files_downloaded` with two files of `GSE1`, each with its own URL
- **WHEN** a lineage walk goes backward from one file
- **THEN** the walk reaches the download activity, and the source entity with the URL of that file and the accession `GSE1`
- **AND** the walk does not reach the source of the other file

#### Scenario: A file of a repository

- **WHEN** `applyProvEvent` maps a file of `acme/pipelines` at `0a1b2c`
- **THEN** the file derives from the commit entity of `acme/pipelines` at `0a1b2c`, and the label of that entity names the repository and the commit

#### Scenario: One file with two sources

- **GIVEN** two `files_downloaded` that write one path with one hash and no identity, each from its own URL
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

#### Scenario: Two addresses of one version

- **GIVEN** two `files_downloaded` that write one path with one identity, each from its own URL
- **WHEN** a fold gets the two entries
- **THEN** the document has one source entity with the two addresses, and one derivation

#### Scenario: Two files from one address

- **GIVEN** a `files_downloaded` with two files that have an identity and one URL
- **WHEN** `applyProvEvent` maps it
- **THEN** the document has two source entities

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
`inflexa:agent-user-{safe}.{digest(id)}`, where `safe` is the id with one `_` in place of
each other UTF-16 code unit. Two ids SHALL NOT give one agent. The PHI audit SHALL examine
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
is an `input_used` event in a step and a `file_read` event outside a step, and no list
of inputs exists.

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

### Requirement: A file can have an identity

A key of a file SHALL have a hash, an identity, or both. An identity SHALL have the
optional members `analysisId`, `runId`, and `version`. With an identity, the digest of
the name SHALL be over the RFC 8785 text of the list `[analysisId, path, version]`,
with `null` for an absent member, and the name SHALL be `inflexa:file-id-{digest}`. The
hash and the run SHALL NOT be in the name. Two keys with a different analysis, path, or
version SHALL NOT have one name, and no key with an identity SHALL have the name of a key
with no identity. The entity SHALL carry the members as `inflexa:analysisId`,
`inflexa:runId`, and `inflexa:version`. With no identity, the name SHALL be
`inflexa:file-{digest}` over `{path}|{hash}`. `applyProvEventDelta` SHALL refuse a key with no hash and no
identity.

#### Scenario: A reader that does not know the hash

- **GIVEN** a `file_written` of an output with its hash and the identity of its run
- **WHEN** a later step reads the path with the same identity and no hash
- **THEN** the document has one entity of the file, with the hash

#### Scenario: Two reads that nobody can identify

- **WHEN** two steps read one path, each with a version `unknown:{run}/{step}`
- **THEN** the document has two entities

#### Scenario: A hash that looks like an identity

- **GIVEN** a file with an identity, and a file with a path and a hash whose join is the
  RFC 8785 text of that identity
- **WHEN** `applyProvEvent` maps a read of each one
- **THEN** the document has two entities

#### Scenario: An event with no identity

- **WHEN** `applyProvEvent` maps an event of the golden history
- **THEN** its statements are byte-identical to the ones of the kernel before the identity

### Requirement: A read says what the reader received

The `used` relation of a read of a file with an identity SHALL carry `inflexa:digest`,
with the value `none` when the event gives no digest. It SHALL carry the version of the
read as `inflexa:version`, and the version of the identity when the event gives none. It
SHALL carry the ranges as `inflexa:ranges`, and the reason as `inflexa:unidentified`,
when the event gives them. The text of the ranges SHALL be `{unit}={first}-{last},...`,
with the unit `bytes` or `pages`.

The id of the relation SHALL end with `{fileDigest}-{readDigest}`. The `readDigest` SHALL
be the digest of the RFC 8785 text of the list `[version, ranges, digest, unidentified]`,
with `null` for an absent member. No fact of a read SHALL be in the name of the file or
on its entity.

A command and a script SHALL declare the entity of each file with an identity that they
read or wrote. A command that ran a script with an identity which it also wrote SHALL
have a `used` edge to the output only when no input has the path of the script and the
analysis of the output.

`applyProvEventDelta` SHALL refuse facts of a read on a file with no identity, and an
`analysisId` beside an identity. A read of a file with no identity SHALL give the
statements of the kernel before this requirement.

#### Scenario: Two parts of a file

- **WHEN** a step reads the bytes 0 to 9 and 20 to 29 with a digest
- **THEN** the relation has `inflexa:ranges` `bytes=0-9,20-29` and the digest

#### Scenario: Two reads of one file by one activity

- **WHEN** a script reads the bytes 0 to 9 of a file with one digest, and then the bytes
  20 to 29 with another digest
- **THEN** the document has two `used` relations, and each one has its range and its digest

#### Scenario: Nobody computed a digest

- **WHEN** a step reads a file with an identity, and the event gives no digest
- **THEN** the relation has `inflexa:digest` `none`

#### Scenario: Only a command names a file

- **GIVEN** a `command_executed` that read a project file with an identity
- **WHEN** a fold gets the entry of this event only
- **THEN** the document has the entity of the file with its path and its version

#### Scenario: A command that writes its script again

- **GIVEN** a `command_executed` whose script is an input with the version `sha256:01` and
  an output, each with an identity
- **WHEN** `applyProvEvent` maps it
- **THEN** the command has one `used` edge, to the file with the version `sha256:01`

#### Scenario: An input of another analysis has the path of the script

- **GIVEN** a `command_executed` that wrote its script, and an input of another analysis
  with the same path
- **WHEN** `applyProvEvent` maps it
- **THEN** the command has a `used` edge to the two files

### Requirement: An act can have a key

A call ref, a script run ref, a download ref, and a command ref SHALL take an optional
`callKey`. With a key, the digest of the activity SHALL be over the key only, and
`commandQName` SHALL give the same name for the key. The host MUST give the SHA-256 of the
turn or the step and the call id, in lowercase hex. With no key, each identifier of a
command, a call, and a script SHALL be as before.

#### Scenario: One call id in two turns

- **WHEN** two events have one thread and one call id, and two keys
- **THEN** the document has two activities

#### Scenario: Two commands with no output

- **WHEN** one step runs `ls` and `pwd`, each with its own key and no output
- **THEN** the document has two command activities, and each one has its own text

### Requirement: The generation of a file names its activity

The generation of a file with an identity, and of a file by an act with a key, SHALL have
the id `inflexa:gen-{fileDigest}-{digest(activity)}`, with the QName of the activity. With
no identity and no key, the id SHALL be `inflexa:gen-{fileDigest}`.

#### Scenario: Two calls write the same bytes to one path

- **WHEN** a fold gets a `file_written` of each of two calls with a key
- **THEN** the file has two generations, and the fold reports no amended attribute

#### Scenario: One call writes a script and runs it

- **WHEN** a `file_written` of a call and a `command_executed` have one key and one file
- **THEN** the file has two generations, one by the call and one by the command

#### Scenario: Two downloads of one file with no key

- **WHEN** a `files_downloaded` of each of two steps has one file with one identity, and no
  key
- **THEN** the file has two generations, one by each download

### Requirement: The kernel refuses a wrong form

`applyProvEventDelta` SHALL give `prov_apply_failed` for an event with one of these texts
in another form:

- a `callKey`: 64 lowercase hex characters
- the version of a file: `sha256:` and 64 lowercase hex characters, or `version:` and a text
  that is not empty, or `unknown:` and characters of `[A-Za-z0-9._/-]`
- the digest of a read: `{scheme}:{hex}` with 64 to 128 lowercase hex characters, or `none`
- the ranges of a read: whole numbers from 0 for `bytes` and from 1 for `pages`, and no
  span with a last unit before its first unit
- the reason of a read that nobody can identify, and the word of `step_reads`: at most 64
  lowercase letters, hyphens, and underscores, with a letter at each end
- a folder of a run: `/project/{sourceId}`, with an id that has only characters of
  `[A-Za-z0-9._-]` and that is not `.` or `..`

It SHALL also give `prov_apply_failed` for an event with a text that is not well-formed
Unicode. The error SHALL NOT hold the text.

#### Scenario: The texts of a host

- **WHEN** an event has a disk version of four numbers, an entity tag with its quotes, a
  BLAKE3 digest, the word `too_long`, or a folder with a UUID
- **THEN** `applyProvEventDelta` gives a delta

#### Scenario: Two paths that are not well-formed

- **GIVEN** a read of a file with a hash and no identity, and a path with a lone surrogate
- **WHEN** `applyProvEventDelta` maps it
- **THEN** it gives `prov_apply_failed`, because the digest reads the surrogate as U+FFFD

#### Scenario: The message of an error in the place of a word

- **WHEN** `applyProvEventDelta` maps a `step_reads` with the word
  `ENOENT: /home/jane/ward.csv`
- **THEN** it gives `prov_apply_failed`, and the error does not have this text

### Requirement: An act has the start time that its event gives

A call ref, a script run ref, and a download ref SHALL take an optional `startedAtMs`.
The activity SHALL start at this time, and it SHALL have no end time. With no
`startedAtMs` it SHALL have no formal time. A command SHALL have none.

#### Scenario: The time of a call

- **WHEN** `applyProvEvent` maps a `file_written` of a call with `startedAtMs`
- **THEN** the call activity has this time as its start, and no end

### Requirement: A read outside a step is core format

The core union SHALL carry `file_read` with a call ref, an input, and the model id. The
mapping SHALL append the call activity with the type `inflexa:FileToolRead`, its
associations, the entity of the file, and `used(call, file)` with the prefix
`inflexa:used-call-{callDigest}` and the end that the key of the file gives. When the
input names the source of a download, it SHALL append the source and the derivation, as `input_used` does.

#### Scenario: An agent of a chat reads a project file

- **WHEN** `applyProvEvent` maps a `file_read`
- **THEN** the call activity uses the file, and it is associated with the person and
  with the model
- **AND** the file has no generation

### Requirement: A step says whether its reads are complete

The core union SHALL carry `step_reads` with a step ref and a word. The mapping SHALL
put the word on the activity of the step as `inflexa:reads`: `complete`, or the reason
why the reads are not complete.

#### Scenario: The end of the step comes later

- **WHEN** a fold gets a `step_reads` and a `step_completed` of one step
- **THEN** the step has one activity with the word, the status, and the end time

### Requirement: A run names the folders that it can see

`run_started` SHALL take optional `folders`: a list of the paths `/project/{sourceId}`,
or `unknown`. The run activity SHALL carry each path as a value of `inflexa:folder`. An
empty list SHALL give the value `none`. With no `folders`, the activity SHALL have no
such attribute. The event SHALL NOT have the name of a folder.

#### Scenario: A run with no folder

- **WHEN** `applyProvEvent` maps a `run_started` with an empty list
- **THEN** the run activity has `inflexa:folder` `none`

### Requirement: A step names each model that worked

`step_completed` SHALL take one model id or a list of model ids. The mapping SHALL
associate the step with the agent of each one. An empty list SHALL give no model agent.

#### Scenario: A fallback after the first reply

- **WHEN** `applyProvEvent` maps a `step_completed` with two models
- **THEN** the step is associated with two model agents and with the actor

#### Scenario: A cancel before the first reply

- **WHEN** `applyProvEvent` maps a `step_completed` with an empty list
- **THEN** the document has no model agent

### Requirement: The JSON text of a template hides nothing from the PHI audit

`auditProvPhi` SHALL run each rule and each pattern of the caller on these forms of
`inflexa:templateSettings` and `inflexa:templateOverrides`: the text, each string alone,
and each string and each number behind its label and a `=`. The label SHALL be the key,
and for a member `{ name, value }` or `{ slot, reason }` the name or the slot. A
rule SHALL give one finding for each attribute value when one of them matches. A text that is
not JSON SHALL have one form. The depth of the text SHALL NOT make the audit fail, and
the audit SHALL examine each member of the text one time.

#### Scenario: A label that is a key

- **GIVEN** a call activity with the settings `{"mrn": "12345"}`
- **WHEN** the audit runs
- **THEN** it gives one `mrn_identifier` finding on `inflexa:templateSettings`

#### Scenario: A label that is the name of a setting

- **GIVEN** a call activity with the settings `[{"name": "mrn", "value": "12345", "source": "plan"}]`
- **WHEN** the audit runs
- **THEN** it gives one `mrn_identifier` finding on `inflexa:templateSettings`

#### Scenario: A text of any depth

- **GIVEN** settings with 100,000 arrays around the text `mrn 12345`
- **WHEN** the audit runs
- **THEN** it gives one `mrn_identifier` finding

### Requirement: A hash attribute hides no text from the PHI audit

For `inflexa:hash`, `inflexa:outputHash`, `inflexa:scriptHash`, `inflexa:documentHash`,
`inflexa:commit`, `inflexa:digest`, and `inflexa:version`, `auditProvPhi` SHALL take away
the 40 to 128 lowercase hex characters at the end of a value, and SHALL run each rule on
the rest. The rest is no text when it is empty or `sha256:`. These values are no text also:

- the version of a file on a disk: `version:` and four numbers with a colon between them,
  the last one with 19 digits
- ranges with their form, up to 1 MiB
- the words `none` and `unknown` of `inflexa:folder`

`inflexa:folder` SHALL be a path for the allowlist of the caller. The audit
gives no finding for the name of a record that is not the agent of a person, for a pointer
of a relation to an entity, an activity, or an agent, for `prov:type`, or for a time.

#### Scenario: Free text in an event

- **WHEN** a host puts a personal identifier into a text of an event, and
  `applyProvEventDelta` gives a delta that holds the text in an attribute
- **THEN** the audit of the delta gives a finding

#### Scenario: A personal identifier before a hash

- **WHEN** the audit reads an `inflexa:digest` with the scheme `phone-5551234567` and 64 hex
  characters
- **THEN** it gives one `phone_identifier` finding

#### Scenario: A hash only

- **GIVEN** a pattern of the caller `[0-9]{6}`
- **WHEN** the audit reads an `inflexa:hash` with 64 digits
- **THEN** it gives no finding

#### Scenario: A folder of the host

- **GIVEN** the allowlist `/project`
- **WHEN** the audit reads `inflexa:folder` `/home/jane/ward`
- **THEN** it gives one `path_not_allowlisted` finding

### Requirement: The time of each rule of the PHI audit is linear

The time of each built-in rule of `auditProvPhi` SHALL grow with the length of a text, and not with
its square. The rule for a record number SHALL find a number with its first digit in the
first 65 characters.

#### Scenario: A long text with no space

- **GIVEN** a command with a text of 1 MiB and no space
- **WHEN** the audit runs
- **THEN** it completes in less than 2 seconds

### Requirement: One table says what each key holds

The kernel SHALL have one table of the keys of a document. Each line SHALL say if the key
holds a fact, a name, or a text. For `prov:label` the line SHALL say it for each
`prov:type`: a text on an `inflexa:DownloadSource`, and no text on each other record that
has a label. No other list of the keys SHALL exist. The attributes of a statement builder
SHALL have a type that comes from the table, thus a key or a label with no line SHALL NOT
compile. A string with the mark of a text SHALL NOT compile under the key of a fact or of
a name, or as a part of a digest.

These keys hold a text: `inflexa:command`, `inflexa:args`, `inflexa:planSummary`,
`inflexa:templateLabel`, `inflexa:templateSettings`, `inflexa:templateOverrides`,
`inflexa:title`, `inflexa:url`, `inflexa:name`, `inflexa:slug`, and the `prov:label` of an
`inflexa:DownloadSource`. The name of a file, a script, a step, a block of a report, a
repository, a dataset, and a program is a name, and so is the id of a template.

#### Scenario: A new key

- **WHEN** a builder gives a record a key that has no line in the table
- **THEN** the build fails

#### Scenario: A key that the types did not find

- **WHEN** the delta of an event has a key with no line in the table, or a `prov:label` on a
  record with no type or with one type that has no line
- **THEN** `applyProvEventDelta` gives `prov_apply_failed`, and the error does not have the key

### Requirement: The host decides which texts an entry keeps

`applyProvEventDelta` SHALL take a filter with a version and with one rule for each key
that holds a text. A key with a text SHALL stay only when the rule of the key gives `keep` for
each value of the key, thus the kernel can stop at the first other answer. A rule that throws
SHALL leave the text out. The filter SHALL change no value, and it SHALL have no effect on
a fact, a name, the name of a record, or a relation. `applyProvEvent` SHALL take no
filter. `keepAllTexts` SHALL be a filter with the version `keep-all` that keeps each text.

A filter with no rule for a key that holds a text SHALL NOT compile.

#### Scenario: A host that keeps no text

- **GIVEN** each event of the core union with a marker in each of its texts
- **WHEN** `applyProvEventDelta` maps it with a filter that leaves each text out
- **THEN** no part of the delta has the marker

#### Scenario: A host that keeps each text

- **GIVEN** the same events
- **WHEN** `applyProvEventDelta` maps them with `keepAllTexts`
- **THEN** each text is in the delta, and each fact, each name, and each relation is equal
  to the ones of the filter that leaves each text out

#### Scenario: A rule that throws

- **WHEN** the rule of `inflexa:command` throws
- **THEN** the delta has no `inflexa:command`, and `inflexa:leftOut` names it

#### Scenario: One text of two goes

- **GIVEN** a delta in which one key of a record has two texts
- **WHEN** the rule keeps one of them
- **THEN** the record has none of the two, and `inflexa:leftOut` names the key

### Requirement: A record says which filter it passed

A record of a delta that has a text before the filter SHALL carry `inflexa:phiFilter` with
the version of the filter, also when the filter keeps each text. When the filter leaves a
text out, the record SHALL also carry `inflexa:leftOut` with each absent key, sorted. A
record with no text SHALL carry none of the two. The version SHALL have 1 to 100 characters
of `[A-Za-z0-9._+-]`. `applyProvEventDelta` SHALL give `prov_apply_failed` for each event
when the version has another form, is absent, or is no text.

#### Scenario: A command on a host that keeps no text

- **WHEN** a command with arguments passes a filter with the version `1.2.0` that leaves
  each text out
- **THEN** its record has `inflexa:leftOut` with `inflexa:args` and `inflexa:command`, and
  `inflexa:phiFilter` `1.2.0`

#### Scenario: A build that does not set the version

- **WHEN** the version of the filter is `undefined`
- **THEN** `applyProvEventDelta` gives `prov_apply_failed` for each event, also for one with no text

#### Scenario: A run with no summary

- **WHEN** a `run_started` with no plan summary passes a filter
- **THEN** the record of the run has no `inflexa:phiFilter` and no `inflexa:leftOut`

### Requirement: No name in a delta comes from a text

The name of a record and the id of a relation in a delta SHALL NOT come from a text, also
when the filter keeps the text. `applyProvEventDelta` SHALL give `prov_apply_failed` for a
file with no identity that names an address as its source, because the name of such a source
has the address in its digest.

#### Scenario: Two events that differ in their texts

- **GIVEN** two events that are equal but for their texts
- **WHEN** `applyProvEventDelta` maps each one
- **THEN** the two deltas have the same names and the same ids

#### Scenario: A download with no identity

- **WHEN** `applyProvEventDelta` maps a `files_downloaded` with a URL and a file with no identity
- **THEN** it gives `prov_apply_failed`

### Requirement: The read of a script has a role

The `used` relation from a command to its script, and from a script run to its script, SHALL
carry `prov:role` `script` when the script has an identity. The role SHALL have no effect on
the id of the relation. With no identity, the relation SHALL have no role, as in each stored
document. The script SHALL be one path of one analysis, in each version of it. When files of more
than one analysis have the path, only the files of the analysis of the event SHALL be the script.
When none of them is of that analysis, none of these files SHALL be the script. A file with no
identity that has the path SHALL always be the script. When no file is the script, the path SHALL
stay on the command as `inflexa:unresolvedScript`.

#### Scenario: A command with a script and data

- **GIVEN** a `command_executed` with the script `de.R` and the input `genes.csv`, each with
  an identity
- **WHEN** `applyProvEvent` maps it
- **THEN** the relation to `de.R` has the role `script`, and the relation to `genes.csv` has
  no role

#### Scenario: Two analyses have a file with the path of the script

- **WHEN** a command of the analysis `a1` reads `scripts/de.R` of `a1` and of `a2`
- **THEN** only the relation to the file of `a1` has the role

#### Scenario: Only other analyses have a file with the path of the script

- **WHEN** a command of the analysis `a1` reads `scripts/de.R` of `a2` and of `a3`
- **THEN** no relation has the role, and the command has `inflexa:unresolvedScript`

#### Scenario: Two versions of the script

- **WHEN** a command reads two versions of `scripts/de.R` of its analysis
- **THEN** the relation to each version has the role

#### Scenario: A script that is also an input

- **WHEN** the script of a command is one of its inputs
- **THEN** each read of the script stays one relation with its own facts and has the role, and the
  command has no other relation to it

### Requirement: A command names the programs that ran

A command ref SHALL take optional `programs`: a list of names, or `unknown`. The command
activity SHALL carry each different name as a value of `inflexa:program`, in the order of its
first occurrence. An empty list SHALL
give the value `none`. The words `none` and `unknown` SHALL be a status only when they are the
only value. With no `programs`, the activity SHALL have no such attribute. A name
SHALL have 1 to 255 Unicode code points, with no `/` and no control character, and
`applyProvEventDelta` SHALL give `prov_apply_failed` for another one. It SHALL also do so for a
value that is not `unknown` and not a list of texts.

#### Scenario: A pipe

- **WHEN** a command has the programs `sh`, `samtools`, and `samtools`
- **THEN** its activity has `inflexa:program` with `sh` and `samtools`

#### Scenario: The host does not know the programs

- **WHEN** a command has the programs `unknown`
- **THEN** its activity has `inflexa:program` `unknown`

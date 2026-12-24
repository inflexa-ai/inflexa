# Spec Delta

## ADDED Requirements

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

## MODIFIED Requirements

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

## ADDED Requirements

### Requirement: One table says what each key holds

The kernel SHALL have one table of the keys of a document. Each line SHALL say if the key
holds a fact, a name, or a text. For `prov:label` the line SHALL say it for each
`prov:type`: a text on an `inflexa:DownloadSource`, and no text on each other record that
has a label. No other list of the keys SHALL exist. The attributes of a statement builder
SHALL have a type that comes from the table, thus a key or a label with no line SHALL NOT
compile. A string with the mark of a text SHALL NOT compile under the key of a fact or of
a name, or as a part of a digest.

These keys hold a text: `inflexa:command`, `inflexa:args`, `inflexa:planSummary`,
`inflexa:templateSettings`, `inflexa:templateOverrides`, `inflexa:title`, `inflexa:url`,
`inflexa:name`, `inflexa:slug`, and the `prov:label` of an `inflexa:DownloadSource`. The
name of a file, a script, a step, a block of a report, a template, a repository, a
dataset, and a program is a name.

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

## MODIFIED Requirements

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

### Requirement: The kernel owns the lineage read model

The kernel SHALL provide the one read-side interpretation of a stored dialect
document. `deriveLineageModel(provJson)` SHALL take the exact stored PROV-JSON
string, unify it under `PROV_UNIFY_OPTIONS`, and return a
`{ nodes, edges }` model: typed, presentation-free nodes (`analysis`, `input`,
`file`, `report`, and `report_version` entities, `activity` nodes with the kinds `run`/`step`/`command`/
`file_tool`/`action`, and `agent` nodes with the kinds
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
one, because an absent text is not the same as no text. An edge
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

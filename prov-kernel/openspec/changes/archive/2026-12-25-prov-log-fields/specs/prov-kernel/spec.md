# prov-kernel

## ADDED Requirements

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

## MODIFIED Requirements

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

The source of a file MUST be a URL, a URL of a GEO accession, a URL of a curated dataset with its version, or a repository with its host and commit. A repository MUST map to the entity `inflexa:commit-{commitDigest}`, and each other source to an entity `inflexa:source-{sourceDigest}` with the type `inflexa:DownloadSource`. Each source entity MUST carry a `prov:label` that names the source. The activity MUST have no edge to a source, because one download can have many sources. Each file MUST get its entity with the producer `download`, its generation edge to the activity under the shared `gen-{fileDigest}` id or under the id that names the activity, and a derivation from its source with the id `inflexa:deriv-source-{fileDigest}-{digest(sourceKey)}`. The `sourceKey` MUST be the QName of the source, and for a repository that QName, `|`, and the path of the file in the repository. Thus two sources of one file give two derivations, and one source gives one. Two different sources MUST NOT give one entity. The digest of a source joins its fields with `|`, thus the kernel MUST refuse the event when a field before the last one is empty or holds a `|`. The derivation of a file of a repository MUST carry the path of the file in the repository. The kernel MUST NOT read a clock for a download. A lineage walk MUST also go over the derivation of a file from its source, and over no other derivation.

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

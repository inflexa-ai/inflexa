# The Inflexa PROV dialect — wire format

This document gives the exact rules of the Inflexa PROV dialect. The rules are
sufficient for an independent implementation, for example a Go writer. The
source of truth is `src/`. If the code and this document disagree, the code
wins, and this document has a defect.

A document is W3C PROV, serialized as PROV-JSON. The kernel builds it with
`@inflexa-ai/tsprov` and collapses duplicate records with `unified()` at
serialize time.

The serialized form is minified JSON — no whitespace between tokens. Object
members keep record insertion order, and each top-level section (`entity`,
`agent`, `activity`, each relation kind) appears at the position of its first
record. The committed fixture
`src/__fixtures__/golden-document.json` holds the exact bytes of one fully
deterministic document. A conforming producer must reproduce it
byte-for-byte, and the golden test compares the raw serialized string against
it.

The formats of the provenance log are in the
[log vectors](https://github.com/inflexa-ai/inflexa/tree/main/prov-kernel/vectors).

## Namespace

Each Inflexa-minted identifier lives under one namespace:

| Item | Value |
|-|-|
| Prefix | `inflexa` |
| URI | `https://inflexa.ai/prov#` |

## The digest function

A short stable digest derives each content-keyed QName suffix and each
relation id. The default digest is:

1. Compute SHA-256 over the UTF-8 bytes of the identity string.
2. Take the first 8 bytes of the digest.
3. Read the 8 bytes as one big-endian unsigned 64-bit integer.
4. Render the integer in base36 with lowercase digits (`0-9a-z`).

The digest is **injectable**. It is identity-load-bearing: each file, command,
and model-agent QName embeds its output. A producer with existing
documents must keep its historical digest function, or its identifier space
forks. The default digest is canonical for new documents.

The `analysisId`, `runId`, and `stepId` values embed **as they are** into QNames
and relation ids. The host must supply values that have only characters of
`[A-Za-z0-9._-]`.

Some names join fields. Two facts give two names only under these conditions. The
host must hold them, because the kernel does not check them:

- The `runId` is a UUID. The name of a step joins the run id and the step id with `-`,
  thus only a fixed length keeps the two apart.
- The hash of a file has no `|`. A hash is `sha256:{hex}`, or `version:{version}` with
  the text that the host gives as the version.
- The thread id is not empty, it has no `|`, and it is not the id of a run.
- The digest function gives only the characters `0-9a-z`. The PHI audit finds the id of a
  person before the digest.

Some facts share one name also under these conditions:

- A program is one agent for all its versions.
- Two commands with one set of outputs in one step are one activity.
- Two calls with one id in one thread are one activity.

The id of a user actor can have each character:

- `userKey(id) = id`, if each character of the id is in `[A-Za-z0-9_-]`.
- `userKey(id) = {safe}.{digest(id)}` for each other id, where `safe` is the id with
  one `_` in place of each other UTF-16 code unit. Thus `auth0|a.b` and `auth0_a_b` give two agents.
  No id of the first kind has a dot, thus it is never the key of another person.

## QName formats

`digest(s)` is the injected digest. `|` is the literal pipe character.

### Agents

| Kind | QName | Attributes |
|-|-|-|
| user | `inflexa:agent-user-{userKey(id)}` | `prov:type` `prov:Person` |
| anonymous | `inflexa:agent-anonymous` | `prov:type` `prov:Person`, `prov:label` `Anonymous user` |
| system | `inflexa:agent-system` | `prov:type` `prov:SoftwareAgent`, `prov:label` = host label, `inflexa:version`, optional `inflexa:commit` |
| model | `inflexa:agent-model-{digest(model)}` | `prov:type` `["prov:SoftwareAgent", "inflexa:Model"]`, `prov:label` = model, `inflexa:model` |

The user QName keys on an **opaque stable id**, never on personal data. A
document is immutable and signed, thus the identity-bearing key must not
change when a person changes an email address, and a writer must not be
forced to embed personal data into an identifier. The agent of a person has no
other attribute.

The model identifier is the vendor-qualified `{provider}/{model}` name.

### Entities

| Kind | QName | Attributes |
|-|-|-|
| analysis subject | `inflexa:analysis-{analysisId}` | `prov:type` `inflexa:Analysis`, optional `inflexa:name`, optional `inflexa:slug` |
| file | `inflexa:file-{digest("{path}\|{hash}")}` | see below |
| report | `inflexa:report-{digest(threadId)}` | `prov:type` `inflexa:Report`, `inflexa:threadId`, optional `inflexa:parentThreadId` |
| report version | `inflexa:report-version-{digest(versionId)}` | `prov:type` `inflexa:ReportVersion`, `inflexa:versionId`, `inflexa:threadId` |
| repository commit | `inflexa:commit-{digest("{host}\|{repository}\|{commit}")}` | `prov:type` `inflexa:RepositoryCommit`, `prov:label` `{host}/{repository}@{commit}`, `inflexa:host`, `inflexa:repository`, `inflexa:commit` |
| download source | `inflexa:source-{digest("{accession}\|{dataset}\|{version}\|{url}")}` | `prov:type` `inflexa:DownloadSource`, `prov:label` and `inflexa:url` the URL, optional `inflexa:accession`, optional `inflexa:dataset` and `inflexa:version` |

For the download source, each absent field contributes the empty string. A field before
the last one must not be empty and must have no `|`. The kernel refuses an event with
such a field, thus no two sources give one entity. `applyProvEventDelta` then gives an
error and no delta. `applyProvEvent` throws, and the document of the caller can keep a
part of the statements of the event.

The file digest is `fileDigest = digest("{path}|{hash}")` over the
analysis-relative path and the content hash. A written file and an input read
key into the **same** space, thus a read of a prior run's output resolves to
the entity that the write generated.

A written file carries `prov:type` `inflexa:File`, `inflexa:path`,
`inflexa:hash`, `inflexa:size`, and `inflexa:producer` (`command`,
`file_tool`, `script`, or `download`). A read input carries `inflexa:path`, `inflexa:hash`,
`inflexa:source` (`input`, `project`, or `artifact`), optional
`inflexa:fileId`, and optional `inflexa:analysisId`, with no `prov:type`. The
path of a `project` input is its canonical `/project/{sourceId}/{path in source}`,
thus two analyses that read one project file key one entity. The path of an
input of another analysis is relative to that analysis, and `inflexa:analysisId`
names it, thus the read keys the entity that the producing analysis generated.

### Activities

| Kind | QName | Formal times |
|-|-|-|
| lifecycle action | `inflexa:action-{mintActionId()}` | start = end = the model clock at append time |
| plan approval | `inflexa:action-{mintActionId()}` | start = end from `approvedAtMs` |
| run | `inflexa:run-{runId}` | start from `startedAtMs`, end from `completedAtMs` |
| step | `inflexa:step-{runId}-{stepId}` | end from `completedAtMs` |
| command | `inflexa:cmd-{runId}-{stepId}-{groupDigest}` | none |
| call | `inflexa:call-{callDigest}` | none |
| script run | `inflexa:script-{scriptDigest}` | none |
| download | `inflexa:download-{downloadDigest}` | none |

`mintActionId` mints one fresh id per genuine user action. The default minter
is a random UUID. The model clock (`now`) defaults to the wall clock. Both are
injectable, and a lifecycle action (`inflexa:CreateAnalysis`, one of the nine
session and report types below, or a host-defined type through the generic lifecycle-action
builder) is deliberately not deterministic by default. The plan approval
(`inflexa:ApprovePlan`) mints its id the same way, but it takes its formal
times from the payload and not from the model clock.

The command group digest is:

```
groupDigest = digest( sort(map(outputs, fileDigest)).join("|") )
```

Sort the per-output `fileDigest` strings lexicographically, join them with
`|`, then digest the joined string. The command activity carries `prov:type`
`inflexa:Command` with `inflexa:command`, optional `inflexa:args`,
`inflexa:exitCode`, optional `inflexa:durationMs`, and optional
`inflexa:unresolvedScript`. `inflexa:args` is the argument vector as POSIX shell
text, and it is present **only when the vector has at least one element** — an
empty vector emits no attribute. Join the text of each element with one space:

- An element that is not empty and has only the characters
  `A-Z a-z 0-9 _ @ % + = : , . / -` is its own text.
- Each other element is in single quotes, with each single quote in it as
  `'\''`. Thus `["A B"]` is `'A B'`, and `["A", "B"]` is `A B`.

A command activity
carries **no formal time**: its observation timestamp is replay-unstable, and
a replay-unstable value must not enter an identifier or a formal PROV
position.

A call activity records one file-tool invocation (for example `write_file`).
The call digest is:

```
callDigest = digest( "{runId}|{stepId}|{invocationId}" )   with a step ref
callDigest = digest( "{threadId}|{invocationId}" )         without a step ref
```

Without a step ref, an absent thread id contributes the empty string. An
invocation id is replay-stable, but it is unique per agent loop only. Thus
the digest mixes in a scope disambiguator. The call activity carries
`prov:type` `inflexa:FileToolWrite`, `inflexa:tool`, `inflexa:invocationId`,
and the optional `inflexa:threadId`. A call activity carries **no formal
time**, for the same reason as a command activity.

A script run activity records one script that an agent ran in a session
(`run_script`). The script digest is:

```
scriptDigest = digest( "{threadId}|{invocationId}" )
```

An absent thread id contributes the empty string. The activity carries
`prov:type` `inflexa:ScriptRun`, `inflexa:invocationId`, the optional
`inflexa:threadId`, one `inflexa:tool` value for each different tool that the
script called, and `inflexa:ok`. An attribute holds a set of values, thus it does not
give the number or the order of the calls. The activity carries no `inflexa:tool` when
the script called no tool. It carries **no formal time**, for the same reason as a
command activity.

A download activity records one call that wrote files from the internet. The
download digest is:

```
downloadDigest = digest( "{threadId}|{invocationId}" )
```

An absent thread id contributes the empty string. The activity carries
`prov:type` `inflexa:Download`, `inflexa:invocationId`, and the optional
`inflexa:threadId`. The activity carries **no formal time**, for the same
reason as a command activity. It has no edge to a source, because the files of
one download can have different sources.

Run and step activities carry terminal attributes on completion:
`inflexa:status` and optional `inflexa:durationMs`. A run also carries
`inflexa:runId` and optional `inflexa:planSummary`. A step also carries
`prov:type` `inflexa:Step`, `inflexa:runId`, and `inflexa:stepId`.

### Script resolution

A command ref can name a `scriptPath` with no hash. The builder resolves the
path against `(path, hash)` pairs that it already holds: first the group's
**outputs**, then its **inputs**, first match wins. A resolved script adds a
`used` edge from the command activity to the script's file entity, under the
same `inflexa:used-cmd-…-{fileDigest}` id scheme as every other command read.
Thus a script that is also a listed input gets **one** merged `used` edge, not
two. A path that matches neither list has no `(path, hash)` key, so it seeds
no entity and no edge — the path instead rides the command activity as the
`inflexa:unresolvedScript` attribute.

## Time serialization

Each formal time (`prov:startTime`, `prov:endTime`, and the `prov:time` of a
timed relation) serializes in the Python `datetime.isoformat()` shape:

```
YYYY-MM-DDTHH:MM:SS[.ffffff]+00:00
```

The rules are:

- The offset is always written as `+00:00` for UTC, never `Z`. The kernel
  supplies every instant in UTC, thus the offset is always `+00:00`.
- When the instant has zero milliseconds, there is **no** fractional part.
- When the instant has non-zero milliseconds, the fractional part is exactly
  **6 digits**: the millisecond value times 1000, left-padded with zeros.

Examples: epoch-ms `1700000000000` serializes as `2023-11-14T22:13:20+00:00`;
epoch-ms `1700000100123` serializes as `2023-11-14T22:15:00.123000+00:00`.

## Attribute encodings

PROV-JSON attribute values encode per JSON type of the supplied value:

| Value type | Encoding | Dialect attributes |
|-|-|-|
| string | plain JSON string | `inflexa:path`, `inflexa:hash`, `inflexa:name`, `inflexa:slug`, `inflexa:command`, `inflexa:args`, `inflexa:tool`, `inflexa:source`, `inflexa:fileId`, `inflexa:analysisId`, `inflexa:status`, `inflexa:runId`, `inflexa:stepId`, `inflexa:planSummary`, `inflexa:unresolvedScript`, `inflexa:invocationId`, `inflexa:version`, `inflexa:commit`, `inflexa:model`, `inflexa:threadId`, `inflexa:parentThreadId`, `inflexa:sessionKind`, `inflexa:blockId`, `inflexa:blockKind`, `inflexa:title`, `inflexa:outputPath`, `inflexa:outputHash`, `inflexa:scriptHash`, `inflexa:documentHash`, `inflexa:versionId`, `prov:label`, `prov:type` (the type name is a plain string) |
| boolean | plain JSON boolean | `inflexa:replaced`, `inflexa:ok` |
| integral number | `{"$": "n", "type": T}`, where T is the integer type below | `inflexa:size`, `inflexa:exitCode`, `inflexa:durationMs` |
| non-integral number | `{"$": "n", "type": "xsd:double"}` | none in the dialect |
| multiple values | JSON array of the encoded values | the model agent's `prov:type`, a derivation's `inflexa:source`, a script run's `inflexa:tool` |

The value `$` is always a JSON string. An integral number has all its digits,
no exponent, and the first of these types whose range holds it: `xsd:int`
(32-bit signed), `xsd:long` (64-bit signed), `xsd:integer`. Thus a size of
3000000000 is `{"$": "3000000000", "type": "xsd:long"}`. The integral test is on
the value, not on a declared type. Every numeric dialect attribute is integral.

A kernel before the version that takes tsprov 0.7.0 wrote `$` as a JSON number,
and it gave each integral number the type `xsd:int`. It also wrote anonymous
relations that are equal in each attribute as a JSON array of records below one
blank-node id. A reader of stored documents must accept a number and text as the
same value, and a record and an array of records below one id.

The formal PROV attributes of a record come before its other attributes. They
have this order:

| Record | Formal attributes, each with the prefix `prov` |
|-|-|
| `activity` | `startTime`, `endTime` |
| `wasGeneratedBy`, `wasInvalidatedBy` | `entity`, `activity`, `time` |
| `used` | `activity`, `entity`, `time` |
| `wasInformedBy` | `informed`, `informant` |
| `wasAssociatedWith` | `activity`, `agent`, `plan` |
| `wasAttributedTo` | `entity`, `agent` |
| `actedOnBehalfOf` | `delegate`, `responsible`, `activity` |
| `wasDerivedFrom` | `generatedEntity`, `usedEntity`, `activity`, `generation`, `usage` |
| `specializationOf` | `specificEntity`, `generalEntity` |

A fold of the log does not have this order: its
document is RFC 8785 text. Refer to
[the fold](https://github.com/inflexa-ai/inflexa/tree/main/prov-kernel/vectors#the-fold).

## Relation identifiers

`unified()` merges records by identifier. Of the anonymous relations that are
equal in each attribute, it keeps the first. Two anonymous relations that differ
in one attribute do not merge. Thus each execution relation carries a deterministic id, and it omits
the formal time argument. `aDigest = digest(agentQName)`.

| Relation | Identifier |
|-|-|
| run associated with agent | `inflexa:assoc-run-{runId}-{aDigest}` |
| run used analysis | `inflexa:used-run-{runId}` |
| step informed by run | `inflexa:informed-{runId}-{stepId}` |
| step associated with agent | `inflexa:assoc-step-{runId}-{stepId}-{aDigest}` |
| command informed by step | `inflexa:informed-cmd-{runId}-{stepId}-{groupDigest}` |
| command associated with agent | `inflexa:assoc-cmd-{runId}-{stepId}-{groupDigest}-{aDigest}` |
| call informed by step | `inflexa:informed-call-{callDigest}` |
| call associated with agent | `inflexa:assoc-call-{callDigest}-{aDigest}` |
| script run associated with agent | `inflexa:assoc-script-{scriptDigest}-{aDigest}` |
| script run used file | `inflexa:used-script-{scriptDigest}-{fileDigest}` |
| download associated with agent | `inflexa:assoc-download-{downloadDigest}-{aDigest}` |
| file derived from source | `inflexa:deriv-source-{fileDigest}-{digest(sourceKey)}` |
| run informed by plan approval | `inflexa:informed-approval-{runId}` |
| model delegation | `inflexa:delegation-{digest(modelQn)}-{digest(responsibleQn)}` |
| model association | `{assocIdBase}-{digest(modelQn)}` |
| file generation | `inflexa:gen-{fileDigest}` |
| file attribution | `inflexa:attr-{fileDigest}-{aDigest}` |
| file derived from analysis | `inflexa:deriv-{fileDigest}` |
| command used input | `inflexa:used-cmd-{runId}-{stepId}-{groupDigest}-{fileDigest}` |
| step used input | `inflexa:used-input-{runId}-{stepId}-{fileDigest}` |

`sourceKey` is the QName of the source entity. For a repository it is the QName of
the commit, `|`, and the path of the file in the repository. Thus two sources of
one file give two derivations.

`assocIdBase` is the agent-association id of the same activity without its
`-{aDigest}` suffix. Thus the actor association and the model association of
one activity share one base and differ in the agent digest.

Exactly **one generation edge exists per file entity**. A file that a command
produced gets its `inflexa:gen-{fileDigest}` edge from the command activity. A
file that a file-tool call wrote gets the same id from its call activity. A
file that a script wrote gets the same id from its script run activity. A file
that a download wrote gets the same id from its download activity. A leaf file with
no producing activity gets the same id from its step activity. The five
authorities write the same identifier, thus re-emission merges.

A relation of the analysis creation carries no explicit identifier, and neither
does a relation of the session and report family. Only
the execution relations and the `wasInformedBy` of a plan approval obey the
deterministic-id rule. On
serialization each identifier-less record receives its own blank-node id
`_:idN`: one document-wide counter that starts at 1. The counter goes through
the top-level sections in the order of the document, and through each section in
record insertion order. Thus the numbers of one section are consecutive.

The creation `wasGeneratedBy(analysis, action, time)` has the time of the model
clock. Its `wasAttributedTo` has **no** time.

## The records of the kernel 0.12.0 and of each earlier one

A stored document is signed, thus its records stay. No later kernel writes these
forms, and a reader must accept them:

- `inflexa:email` on the agent of a person.
- `inflexa:args` as the elements with one space between two, and no quotes. A document
  that a later kernel continues can hold the two forms, and nothing in it tells which
  form a text has. Thus the borders of the arguments are certain only in a document that
  a later kernel started.
- `inflexa:agent-user-{safe}` for a user id with a character outside `[A-Za-z0-9_-]`,
  with no digest.
- `inflexa:source-{digest}` and `inflexa:commit-{digest}` with an empty field or a `|` in
  a field before the last one. Two sources can then have one entity.
- `inflexa:deriv-source-{fileDigest}` as the id of the derivation of a file from its
  source. A document that a later kernel continues can say one derivation under this id
  and under the new one. Take two derivations with the same ends as one edge.
- An input that a person added: the entity
  `inflexa:input-{digest("{anchorId}|{path}")}` with `prov:type` `inflexa:Input`,
  `inflexa:path`, and `inflexa:isDir`. The action `inflexa:AddInput` used it, with a
  time. It has an attribution, the analysis derives from it, and it can derive from
  a different analysis. The action `inflexa:RemoveInput` invalidated it, with a time.

## Events

The kernel owns the core event union `ProvEvent` and the apply function
`applyProvEvent(model, doc, event)`. The mapping from an event to its
statements determines the serialized document bytes — the same bytes that the
chain hash signs — thus the mapping is format. A conforming producer must
append the statements below, in the given order, for each event.
`applyProvEvent` is the sole supported producer of core statements; the
per-core-event statement builders are package-internal. A host maps its own
extension events onto `appendLifecycleAction`, the QName derivations, and
tsprov interop; an extension event is not part of this union.

Each event carries the owning `analysisId` and the responsible actor. Each
event except `run_completed` first declares (re-declares) the actor agent per
the agent table, before its own statements. Re-declaration is harmless:
`unified()` collapses same-QName records.

A model-driven event (`step_completed`, `command_executed`, `script_run`, and
a `file_written` with the `call` authority) also appends the model-agent
statements, after the actor association of its activity:

1. the agent `inflexa:agent-model-{digest(model)}`
2. `actedOnBehalfOf(model, actor)`, id
   `inflexa:delegation-{digest(modelQn)}-{digest(actorQn)}`
3. `wasAssociatedWith(activity, model)`, id `{assocIdBase}-{digest(modelQn)}`

A session or report event appends the same agent and the same delegation. Its
model association is **anonymous**, because the association lands on a lifecycle
action. Refer to "The session and report family" below.

### analysis_created

No payload beyond the common fields.

1. the action activity `inflexa:action-{mintActionId()}`, `prov:type`
   `inflexa:CreateAnalysis`, start = end = the model clock
2. `wasAssociatedWith(action, actor)` — anonymous
3. `wasGeneratedBy(analysis, action, time)` — anonymous, timed
4. `wasAttributedTo(analysis, actor)` — anonymous

### run_started

Payload: `runId`, optional `planSummary`, `startedAtMs`.

1. the run activity `inflexa:run-{runId}`, `prov:startTime` from
   `startedAtMs` under the first-wins guard, `prov:type` `inflexa:Run`,
   `inflexa:runId`, optional `inflexa:planSummary`
2. `wasAssociatedWith(run, actor)`, id `inflexa:assoc-run-{runId}-{aDigest}`
3. `used(run, analysis)`, id `inflexa:used-run-{runId}`

The event does not generate the analysis again. `analysis_created` writes the
single generation of the analysis entity.

### run_completed

Payload: `runId`, `status`, `completedAtMs`, optional `durationMs`.

Re-declares the run activity `inflexa:run-{runId}` with `prov:endTime` from
`completedAtMs`, `inflexa:status`, and optional `inflexa:durationMs`. The
event declares no agent and appends no relation. The terminal values write
directly and resolve last-wins at unify.

### plan_approved

Payload: `threadId`, `planId`, `runId`, and `approvedAtMs`, the epoch time of
the approval in milliseconds. The event names no model, because a person
approves and no model drives the act.

1. the action activity `inflexa:action-{mintActionId()}`, start = end = the ISO
   of `approvedAtMs`, `prov:type` `inflexa:ApprovePlan`, `inflexa:threadId`,
   `inflexa:planId`, `inflexa:runId`, in one declaration
2. `wasAssociatedWith(action, actor)` — anonymous
3. `wasInformedBy(run, action)`, id `inflexa:informed-approval-{runId}`

The formal times come from the payload, and never from the model clock. A
recorder applies the event when its bus delivers it, which can follow the
`run_started` of the same run. The host reads `approvedAtMs` before it starts
the run, thus the document places the approval before the start of the run in
either order of delivery. The edge can precede the declaration of the run
activity, and `unified()` merges the run records by QName. The kernel has no
plan entity, thus `inflexa:planId` carries the plan.

### step_completed

Payload: `runId`, `stepId`, `status`, `completedAtMs`, optional `durationMs`,
and the model id.

1. the step activity `inflexa:step-{runId}-{stepId}`, `prov:endTime` from
   `completedAtMs`, `prov:type` `inflexa:Step`, `inflexa:runId`,
   `inflexa:stepId`, `inflexa:status`, optional `inflexa:durationMs`
2. `wasInformedBy(step, run)`, id `inflexa:informed-{runId}-{stepId}`
3. `wasAssociatedWith(step, actor)`, id
   `inflexa:assoc-step-{runId}-{stepId}-{aDigest}`
4. the model-agent statements, with
   `assocIdBase = inflexa:assoc-step-{runId}-{stepId}`

### command_executed

Payload: the step ref, the command ref, and the model id.

1. the command activity `inflexa:cmd-{runId}-{stepId}-{groupDigest}` with the
   command attributes and no formal time
2. `wasInformedBy(command, step)`, id
   `inflexa:informed-cmd-{runId}-{stepId}-{groupDigest}`
3. `wasAssociatedWith(command, actor)`, id
   `inflexa:assoc-cmd-{runId}-{stepId}-{groupDigest}-{aDigest}`
4. the model-agent statements, with
   `assocIdBase = inflexa:assoc-cmd-{runId}-{stepId}-{groupDigest}`
5. per output: `wasGeneratedBy(file, command)`, id
   `inflexa:gen-{fileDigest}`
6. per input: `used(command, file)`, id
   `inflexa:used-cmd-{runId}-{stepId}-{groupDigest}-{fileDigest}`, then the
   resolved script edge per the script-resolution rules

The event references each file entity by QName only. The entity declaration
comes from the `file_written` or `input_used` event for the same
`(path, hash)` key.

### file_written

Payload: the file ref, the model id, and the generation authority (`command`,
`step`, or `call`). A `step` authority requires the step ref. A `call`
authority requires the call ref, and the step ref is optional. A producer
must reject a `step` event with no step ref, and a `call` event with no call
ref.

Only when the authority is `call`, the producer first appends the call
activity, before the file entity:

1. the call activity `inflexa:call-{callDigest}` with the call attributes and
   no formal time
2. only when the payload holds a step ref: `wasInformedBy(call, step)`, id
   `inflexa:informed-call-{callDigest}`
3. `wasAssociatedWith(call, actor)`, id
   `inflexa:assoc-call-{callDigest}-{aDigest}`
4. the model-agent statements, with
   `assocIdBase = inflexa:assoc-call-{callDigest}`

Every authority then appends:

5. the file entity `inflexa:file-{fileDigest}`, `prov:type` `inflexa:File`,
   `inflexa:path`, `inflexa:hash`, `inflexa:size`, `inflexa:producer`
6. only when the authority is `step`: `wasGeneratedBy(file, step)`, id
   `inflexa:gen-{fileDigest}`
7. only when the authority is `call`: `wasGeneratedBy(file, call)`, the same
   id `inflexa:gen-{fileDigest}`
8. `wasAttributedTo(file, actor)`, id `inflexa:attr-{fileDigest}-{aDigest}`
9. `wasDerivedFrom(file, analysis)`, id `inflexa:deriv-{fileDigest}`

When the authority is `command`, the generation edge comes from the
`command_executed` event under the same id. Thus exactly one generation edge
exists per file entity. The model id enters the document only through the
`call` authority. The other two authorities carry it and do not use it.

### input_used

Payload: the step ref and the used-input ref.

1. the read-input file entity `inflexa:file-{fileDigest}`, `inflexa:path`,
   `inflexa:hash`, `inflexa:source`, optional `inflexa:fileId`, optional
   `inflexa:analysisId`, no `prov:type`
2. `used(step, file)`, id `inflexa:used-input-{runId}-{stepId}-{fileDigest}`

The event declares the actor agent too, although its own statements carry no
agent reference.

### script_run

Payload: the model id and the script run ref: the invocation id, the optional
thread id, the optional saved script (path, hash, size), the files that the
script read (path, hash), the files that it wrote (path, hash, size), the
tools that it called, and `ok`.

1. the script run activity `inflexa:script-{scriptDigest}` with the script
   run attributes and no formal time
2. `wasAssociatedWith(scriptRun, actor)`, id
   `inflexa:assoc-script-{scriptDigest}-{aDigest}`
3. the model-agent statements, with
   `assocIdBase = inflexa:assoc-script-{scriptDigest}`

Only when the payload holds the saved script:

4. the file entity of the script, `prov:type` `inflexa:File`,
   `inflexa:path`, `inflexa:hash`, `inflexa:size`, `inflexa:producer`
   `file_tool`
5. `wasAttributedTo(script, actor)`, id `inflexa:attr-{fileDigest}-{aDigest}`
6. `wasDerivedFrom(script, analysis)`, id `inflexa:deriv-{fileDigest}`
7. `used(scriptRun, script)`, id `inflexa:used-script-{scriptDigest}-{fileDigest}`

For each file that the script read, in payload order:

8. `used(scriptRun, file)`, id `inflexa:used-script-{scriptDigest}-{fileDigest}`

For each file that the script wrote, in payload order:

9. the file entity, `prov:type` `inflexa:File`, `inflexa:path`,
   `inflexa:hash`, `inflexa:size`, `inflexa:producer` `script`
10. `wasGeneratedBy(file, scriptRun)`, id `inflexa:gen-{fileDigest}`
11. `wasAttributedTo(file, actor)`, id `inflexa:attr-{fileDigest}-{aDigest}`
12. `wasDerivedFrom(file, analysis)`, id `inflexa:deriv-{fileDigest}`

A read keys into the shared file space and declares no entity, the same as a
command input. Thus a read of a run output resolves to the entity that the run
generated. The script entity has no generation edge: the agent wrote the code
in the call itself.

### files_downloaded

Payload: the model id and the download ref: the invocation id, the optional
thread id, and the files that the download wrote (path, hash, size, source).
The source is one of these:

- a URL
- a URL and the accession that publishes it
- a URL, and the name and the version of a dataset
- the host, the repository (`<owner>/<repo>`), the commit SHA, and the path of
  the file in the repository

1. the download activity `inflexa:download-{downloadDigest}` with the download
   attributes and no formal time
2. `wasAssociatedWith(download, actor)`, id
   `inflexa:assoc-download-{downloadDigest}-{aDigest}`
3. the model-agent statements, with
   `assocIdBase = inflexa:assoc-download-{downloadDigest}`

For each file that the download wrote, in payload order:

4. the file entity, `prov:type` `inflexa:File`, `inflexa:path`,
   `inflexa:hash`, `inflexa:size`, `inflexa:producer` `download`
5. `wasGeneratedBy(file, download)`, id `inflexa:gen-{fileDigest}`
6. `wasAttributedTo(file, actor)`, id `inflexa:attr-{fileDigest}-{aDigest}`
7. the source entity: the commit entity for a repository, else the download
   source entity
8. `wasDerivedFrom(file, source)`, id
   `inflexa:deriv-source-{fileDigest}-{digest(sourceKey)}`, with
   `inflexa:repositoryPath` for a repository
9. `wasDerivedFrom(file, analysis)`, id `inflexa:deriv-{fileDigest}`

An `input_used` whose input names the source of a download writes the
statements 7 and 8 after its own statements. Thus a document with no
`files_downloaded` of the file still names its source, and a document with the
two holds one source entity and one derivation.

### The session and report family

Nine members record a started session and the acts on its report document.
Each one carries the model id. Each one mints one lifecycle action activity,
and the data of the act rides that activity as attributes.

| Member | Activity type | Attributes after `inflexa:threadId` |
|-|-|-|
| `session_created` | `inflexa:CreateSession` | `inflexa:sessionKind`, optional `inflexa:parentThreadId` |
| `report_block_added` | `inflexa:AddReportBlock` | `inflexa:blockId`, `inflexa:blockKind` |
| `report_block_changed` | `inflexa:ChangeReportBlock` | `inflexa:blockId`, `inflexa:blockKind` |
| `report_block_removed` | `inflexa:RemoveReportBlock` | `inflexa:blockId`, `inflexa:blockKind` |
| `report_block_moved` | `inflexa:MoveReportBlock` | `inflexa:blockId`, `inflexa:blockKind` |
| `report_title_set` | `inflexa:SetReportTitle` | `inflexa:title` |
| `report_derivation_run` | `inflexa:RunReportDerivation` | `inflexa:outputPath`, `inflexa:outputHash`, `inflexa:scriptHash`, repeated `inflexa:source` |
| `report_previewed` | `inflexa:PreviewReport` | `inflexa:documentHash` |
| `report_version_recorded` | `inflexa:RecordReportVersion` | `inflexa:versionId`, `inflexa:replaced` |

`inflexa:threadId` is the first attribute of every act. `inflexa:blockKind` is
the kind the block has after the act, in an open vocabulary. The derivation
stamps one `{path}|{hash}` value per source, as a repeated `inflexa:source`
attribute. It stamps no such attribute when the derivation read no source.

Every member appends these statements, in this order:

1. the action activity `inflexa:action-{mintActionId()}`, `prov:type` from the
   table, start = end = the model clock
2. `wasAssociatedWith(action, actor)` — anonymous
3. the SAME action activity again, with the attributes from the table and with
   **no** formal time. Both time slots hold the model clock already, and a
   second stamp is a merge hazard.
4. the model agent and its delegation, per the model-agent statements above
5. `wasAssociatedWith(action, model)` — anonymous. An action takes a fresh id
   per act, thus it is never re-emitted and an identifier would dedupe nothing.

Every member except `session_created` then appends:

6. the report entity of its thread, declared or re-declared
7. `used(action, report, time)` — anonymous, timed

Step 6 is the **lazy mint**: an act whose `session_created` never reached this
document declares the entity itself. Only `session_created` knows a parent
thread, thus a lazy mint writes no `inflexa:parentThreadId`.

A `session_created` of kind `report` appends instead:

6. the report entity, with `inflexa:parentThreadId` when the payload holds one
7. only on the first declaration: `wasGeneratedBy(report, action, time)` —
   anonymous, timed
8. only on the first declaration: `wasAttributedTo(report, actor)` — anonymous

A `session_created` of kind `conversation` mints no entity and appends no
`used` edge. A conversation is the session alone.

A `report_version_recorded` appends after its `used` edge:

8. the version entity `inflexa:report-version-{digest(versionId)}`
9. only on the first declaration: `wasGeneratedBy(version, action, time)` —
   anonymous, timed
10. only on the first declaration: `wasAttributedTo(version, actor)` —
    anonymous
11. only on the first declaration: `specializationOf(version, report)` —
    anonymous. A version IS the report, fixed at one point in time.

**The first-declaration rule.** A producer reads whether the document already
holds a record under the entity's QName. It reads this BEFORE it declares the
entity. It appends the generation edge, the attribution, and the specialization
only when the count is zero. Each of the three relations is anonymous, and the
generation edge lands on a fresh action id. Thus a second generation edge is not
equal to the first, `unified()` keeps the two, and the guard is the only dedupe.

The delta of one event has no earlier document. There, a
`report_version_recorded` with `replaced` true is not the first declaration of
its version, because `replaced` says that an earlier entry made the version.

## The chain rule

A persisted document snapshot participates in a hash chain:

```
seed = SHA-256( empty byte string )
H_1  = SHA-256( seed || bytes(json_1) )
H_n  = SHA-256( bytes(H_{n-1}) || bytes(json_n) )
```

`bytes(H)` decodes the lowercase hex chain hash into its 32 raw bytes.
`bytes(json)` is the UTF-8 encoding of the exact serialized PROV-JSON — no
canonicalization. When there is no previous chain hash, the seed takes its
place. Each chain hash is the lowercase hex encoding of the 32-byte digest.

## Signatures

| Item | Value |
|-|-|
| Algorithm | Ed25519 (WebCrypto) |
| Signed message | the 32 raw bytes that the hex digest decodes to |
| Signature encoding | lowercase hex, 128 characters (64 bytes) |
| Public key | JWK (`kty` `OKP`, `crv` `Ed25519`; key material base64url per JWK) |

The chained path signs the chain hash. The attestation path signs the payload
digest `SHA-256(bytes(json))`, hex-encoded. In both paths the signature covers
the hex-decoded digest bytes, not the hex string.

## The attestation

Before version 0.4.0 this object was named the "sidecar" — artifacts written
under that name exist and verify unchanged, because no field name carries the
old name.

The export attestation is one JSON object. A recipient verifies with the
payload and the attestation alone.

```json
{
    "payloadType": "application/json; profile=prov-json",
    "payloadDigestAlgorithm": "SHA-256",
    "payloadDigest": "<lowercase hex SHA-256 of the exact payload bytes>",
    "payloadDigestMethod": "verbatim",
    "signatureAlgorithm": "Ed25519",
    "signature": "<lowercase hex Ed25519 signature over the digest bytes>",
    "publicKey": { "kty": "OKP", "crv": "Ed25519", "...": "signer public JWK" },
    "kid": "<optional signer id>"
}
```

`payloadType`, `payloadDigestAlgorithm`, `payloadDigestMethod`, and
`signatureAlgorithm` are literals. `payloadDigestMethod` `verbatim` means the
digest input is the exact payload bytes. `kid` is optional: when several
writers sign exports of one document, `kid` says which key signed this one.
Verification ignores it. The public key travels in the attestation, thus the
attestation proves integrity, not origin. For origin trust a host pins the
signer's public key and compares before verification.

### The verdict of an old export

`verifyLegacyCopy` gives the result of an attestation in the form of the verdict
of a proof bundle. An export of this form has no log, and a person can change the
two files together. Thus no question is a `pass`:

| Case | Bytes | Each other question |
| --- | --- | --- |
| The digest and the signature agree with the document | `not checked`, `LEGACY_FORMAT` | `not checked`, `LEGACY_FORMAT` |
| The digest or the signature does not agree with the document | `conflict`, `LEGACY_DIFFERS` | the same |
| The public key, the digest, or the signature is not in its form | `not checked`, `FILE_UNREADABLE` | the same |
| The document has more than 268,435,456 bytes of UTF-8 | `not checked`, `LIMIT` | the same |

A key of small order is not in its form. If the runtime cannot do the check, the
result is an error, and not a verdict.

## Unify semantics

Serialization collapses duplicate records with `unified()` under these
options:

```
formalAttributeConflict: "last"
singleValued: ["inflexa:status", "inflexa:durationMs"]
```

Records with one identifier merge into one. Of equal anonymous relations, the
first stays. A document that is serialized, loaded, and continued gives the same
bytes as a document that received the same statements with no load.

The merge is **last-write-wins**. A durable replay re-emits byte-identical
records, thus last equals first and the merge is a dedupe. A run or step that
resumes after a pause re-declares its activity with a newer terminal outcome,
and that outcome supersedes the earlier one. The `singleValued` list keeps the
custom terminal attributes single-valued under the same rule; without it they
would union into a contradictory multi-value.

One first-wins guard exists: a run start time is stamped only when the
`prov:startTime` slot under that QName is still empty. Run and step end times,
status, and duration are written directly and resolve last-wins at unify.

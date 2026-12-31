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
- The hash of a file with no identity has no `|`. A hash is `sha256:{hex}`, or
  `version:{version}` with the text that the host gives as the version.
- For a call with no key, the thread id is not empty, it has no `|`, and it is not the id
  of a run.
- The key of a call is a SHA-256 over the turn or the step of the call, and the call id.
- One identity of a file has one content and one run. If a path held two contents, the
  identity has a version. Else the file has two values of `inflexa:hash`, and nothing
  reports it.
- A step has one `step_reads` event.
- A `stepId` does not end with the text `-id-` and the digest of a file. No plan gives such
  an id. With it, a read of another step can have the same relation id.
- The digest function gives only the characters `0-9a-z`. The PHI audit finds the id of a
  person before the digest.

Some facts share one name also under these conditions:

- A program is one agent for all its versions.
- Two commands with no key and with one set of outputs in one step are one activity.
- Two calls with no key and with one id in one thread, or in one step, are one activity.

Some texts of a host have a fixed form. A producer must refuse an event with another text,
because a log entry is permanent, and the message of an error can hold the name of a person:

| Text | Form |
|-|-|
| the key of a call | 64 lowercase hex characters |
| the version of a file | `sha256:` and 64 lowercase hex characters, or `version:` and a text that is not empty, or `unknown:` and characters of `[A-Za-z0-9._/-]` |
| the digest of a read | `{scheme}:{hex}`, with 64 to 128 lowercase hex characters, or `none`. The scheme has lowercase letters, digits, and single hyphens |
| the ranges of a read | `bytes=` or `pages=`, and a list of `{first}-{last}` with commas |
| the reason of an unidentified read, and `inflexa:reads` | at most 64 lowercase letters, hyphens, and underscores, with a letter at each end |
| a folder of a run | `/project/{sourceId}`. The id has characters of `[A-Za-z0-9._-]`, and it is not `.` or `..` |
| a program of a command | 1 to 255 Unicode code points, with no `/` and no control character (the category Cc) |
| the version of a filter | 1 to 100 characters of `[A-Za-z0-9._+-]` |

A producer of a log entry must also refuse an event with a text that is not well-formed
Unicode. The digest function reads each lone surrogate as U+FFFD, thus two such paths have
one name.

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
| file | `inflexa:file-{fileDigest}` | see below |
| report | `inflexa:report-{digest(threadId)}` | `prov:type` `inflexa:Report`, `inflexa:threadId`, optional `inflexa:parentThreadId` |
| report version | `inflexa:report-version-{digest(versionId)}` | `prov:type` `inflexa:ReportVersion`, `inflexa:versionId`, `inflexa:threadId` |
| repository commit | `inflexa:commit-{digest("{host}\|{repository}\|{commit}")}` | `prov:type` `inflexa:RepositoryCommit`, `prov:label` `{host}/{repository}@{commit}`, `inflexa:host`, `inflexa:repository`, `inflexa:commit` |
| download source | `inflexa:source-{sourceDigest}` | `prov:type` `inflexa:DownloadSource`, `prov:label` and `inflexa:url` the URL, optional `inflexa:accession`, optional `inflexa:dataset` and `inflexa:version` |

The digest of a download source has two forms:

```
sourceDigest = digest( "{accession}|{dataset}|{version}|{url}" )    for a file with no identity
sourceDigest = fileDigest                                          for a file with an identity
```

The second form is for a log entry. An address is a text, and a reader who guesses it could
find it in a digest, also when the entry does not hold it. Thus two files from one address
have two sources, and one version of one file from two addresses has one source with the two.

In the first form, each absent field contributes the empty string. In the two forms, and in
the digest of a commit, a field before the last one must not be empty and must have no `|`.
The kernel refuses an event with such a field, thus no two sources of a file with no identity
give one entity. `applyProvEventDelta` then gives an error and no delta. `applyProvEvent` throws, and the document of the caller can keep a
part of the statements of the event.

The file digest has two forms:

```
fileDigest = digest( "{path}|{hash}" )                              with no identity
fileDigest = "id-" + digest( RFC8785([analysisId, path, version]) ) with an identity
```

A digest has no hyphen, thus the marker `id-` keeps the names of the two forms apart.

The path is relative to the analysis, and the hash is the content hash. A written file
and an input read key into the **same** space, thus a read of a prior run's output
resolves to the entity that the write generated.

An identity is for a producer of a provenance log. A reader does not always know the
hash of a file, but it knows the members of the identity:

- `analysisId` is the analysis that made the file. It is absent for a file of a project.
- `version` tells apart the files that one path held: `sha256:{hex}`,
  `version:{version of the host}`, or `unknown:{place of the read}` for a read that nobody
  can identify. It is absent when the path holds one file only.
- `runId` is the run that made the file. It is an attribute only, and not in the digest.

An absent member is `null` in the list. Thus the output `runs/r1/s1/x.csv` of the analysis
`a1` has the text `["a1","runs/r1/s1/x.csv",null]`. The members are on the entity as
`inflexa:analysisId`, `inflexa:runId`, and `inflexa:version`. The hash is an attribute,
when the event gives it. A producer must refuse a file with no hash and no identity.

A written file carries `prov:type` `inflexa:File`, `inflexa:path`,
`inflexa:hash`, `inflexa:size`, and `inflexa:producer` (`command`,
`file_tool`, `script`, or `download`). A read input carries `inflexa:path`, `inflexa:hash`,
`inflexa:source` (`input`, `project`, or `artifact`), optional
`inflexa:fileId`, and optional `inflexa:analysisId`, with no `prov:type`. The
path of a `project` input is its canonical `/project/{sourceId}/{path in source}`,
thus two analyses that read one project file key one entity. The path of an
input of another analysis is relative to that analysis, and `inflexa:analysisId`
names it, thus the read keys the entity that the producing analysis generated.

**One read is one relation.** The facts of a read of a file with an identity are on its
`used` relation. They are never in the name of the file or on its entity:

| Attribute | Value |
|-|-|
| `inflexa:version` | optional, the version that the reader received, in the form of the identity. If the event gives none, it is the version of the identity |
| `inflexa:ranges` | optional, the parts that the reader received: `{unit}={first}-{last},...`. The unit is `bytes`, from 0, or `pages`, from 1. The first and the last unit are in the part. A read that received no part has no text after the `=` |
| `inflexa:digest` | `{scheme}:{hex}` over the received parts, or `none`. The host owns the scheme |
| `inflexa:unidentified` | optional, a word that says why nobody can identify the file |

Each such read has `inflexa:digest`. A read of a file with no identity has none of the
four, and a producer must refuse an event that gives them. The ranges and the digest
together say what the reader received:

- Ranges: these parts.
- No ranges, and a digest: the whole file.
- No ranges, and the digest `none`: the record does not say the parts. Nobody knows them, or
  they are too many for one log entry. A producer that knows that the reader received the
  whole file, and that has no digest, gives the full range.

A host joins the ranges that touch. If the relation is still too long for one log entry, the
event gives no ranges and no digest.

The id of the relation has the digest of the facts:

```
readDigest = digest( RFC8785([version, ranges, digest, unidentified]) )
```

An absent member is `null`. Thus an activity can read two parts of one file, and each
part keeps its own digest. With one id, a merge gives a set of ranges and a set of
digests, and nobody can tell which ones belong together.

### Activities

| Kind | QName | Formal times |
|-|-|-|
| lifecycle action | `inflexa:action-{mintActionId()}` | start = end = the model clock at append time |
| plan approval | `inflexa:action-{mintActionId()}` | start = end from `approvedAtMs` |
| run | `inflexa:run-{runId}` | start from `startedAtMs`, end from `completedAtMs` |
| step | `inflexa:step-{runId}-{stepId}` | end from `completedAtMs` |
| command | `inflexa:cmd-{runId}-{stepId}-{groupDigest}` | none |
| call | `inflexa:call-{callDigest}` | start from `startedAtMs`, else none |
| script run | `inflexa:script-{scriptDigest}` | start from `startedAtMs`, else none |
| download | `inflexa:download-{downloadDigest}` | start from `startedAtMs`, else none |

`mintActionId` mints one fresh id per genuine user action. The default minter
is a random UUID. The model clock (`now`) defaults to the wall clock. Both are
injectable, and a lifecycle action (`inflexa:CreateAnalysis`, one of the nine
session and report types below, or a host-defined type through the generic lifecycle-action
builder) is deliberately not deterministic by default. The plan approval
(`inflexa:ApprovePlan`) mints its id the same way, but it takes its formal
times from the payload and not from the model clock.

The command group digest is:

```
groupDigest = digest( callKey )                                     with a key
groupDigest = digest( sort(map(outputs, fileDigest)).join("|") )    with no key
```

Sort the per-output `fileDigest` strings lexicographically, join them with
`|`, then digest the joined string. The command activity carries `prov:type`
`inflexa:Command` with `inflexa:command`, optional `inflexa:args`,
`inflexa:exitCode`, optional `inflexa:durationMs`, optional `inflexa:program`, and optional
`inflexa:unresolvedScript`. `inflexa:args` is the argument vector as POSIX shell
text, and it is present **only when the vector has at least one element** — an
empty vector emits no attribute. Join the text of each element with one space:

- An element that is not empty and has only the characters
  `A-Z a-z 0-9 _ @ % + = : , . / -` is its own text.
- Each other element is in single quotes, with each single quote in it as
  `'\''`. Thus `["A B"]` is `'A B'`, and `["A", "B"]` is `A B`.

`inflexa:program` has the name of each program that ran for the command, with no folder: each
different name one time, in the order of its first occurrence in the event. It is `none` when no
program ran, and `unknown` when the host did not see them. The two words are a status only when
they are the only value.

A command activity
carries **no formal time**: its observation timestamp is replay-unstable, and
a replay-unstable value must not enter an identifier or a formal PROV
position.

A call activity records one file-tool invocation (for example `write_file`).
The call digest is:

```
callDigest = digest( callKey )                             with a key
callDigest = digest( "{runId}|{stepId}|{invocationId}" )   with a step ref
callDigest = digest( "{threadId}|{invocationId}" )         without a step ref
```

Without a step ref, an absent thread id contributes the empty string. An
invocation id is replay-stable, but it is unique per agent loop only. Thus
the digest mixes in a scope disambiguator. The thread is the same for two turns, and only a
key tells the two apart. The call activity carries
`prov:type` `inflexa:FileToolWrite` for a call that wrote a file and
`inflexa:FileToolRead` for a call that read one, `inflexa:tool`, `inflexa:invocationId`,
and the optional `inflexa:threadId`.

A call that wrote the script of a template also carries `inflexa:template`,
`inflexa:templateLabel`, `inflexa:templateSettings`, `inflexa:templateOverrides`, and the
optional `inflexa:method`, `inflexa:methodLabel`, `inflexa:snapshot`, and
`inflexa:environmentMatch`. The settings and the overrides are JSON text.

A call, a script run, and a download have a start time only when the event gives
`startedAtMs`, and they never have an end time. Only a producer that keeps its first event
for good can give it, because a call that runs again has another time. For each other
producer the time is replay-unstable, as for a command. If two events of one call give two
times, the fold keeps the first one.

A script run activity records one script that an agent ran in a session
(`run_script`). Its `scriptDigest` is the call digest with no step ref. The activity carries
`prov:type` `inflexa:ScriptRun`, `inflexa:invocationId`, the optional
`inflexa:threadId`, one `inflexa:tool` value for each different tool that the
script called, and `inflexa:ok`. An attribute holds a set of values, thus it does not
give the number or the order of the calls. The activity carries no `inflexa:tool` when
the script called no tool.

A download activity records one call that wrote files from the internet. Its
`downloadDigest` is the call digest, with the step ref when a step asked. The activity carries
`prov:type` `inflexa:Download`, `inflexa:invocationId`, and the optional
`inflexa:threadId`. It has no edge to a source, because the files of
one download can have different sources.

Run and step activities carry terminal attributes on completion:
`inflexa:status` and optional `inflexa:durationMs`. A run also carries
`inflexa:runId`, optional `inflexa:planSummary`, and optional `inflexa:folder`. A step
also carries `prov:type` `inflexa:Step`, `inflexa:runId`, `inflexa:stepId`, and optional
`inflexa:reads`.

`inflexa:folder` has one value for each source folder that the run can see: its canonical
path `/project/{sourceId}`. It is `none` when the run can see no folder, and `unknown`
when the host did not say it. No value has the name of a folder.

`inflexa:reads` is `complete` when the document has each read of the step. Else it is the
reason, a word. A step with no `inflexa:reads` says nothing about its reads.

### Script resolution

A command ref can name a `scriptPath` with no hash. The builder resolves the
path against the file keys that it already holds: the group's **outputs** and its
**inputs**. A resolved script has one `used` edge from the command activity to the
script's file entity, under the same `inflexa:used-cmd-…-{fileDigest}` id scheme as
every other command read. The edge of an input is there already.

`scriptPath` names no analysis and no version. Thus these files with the path are the script:

| Files with the path | The script |
|-|-|
| a file with no identity | always |
| files with an identity, and one of them is of the analysis of the event | the files of that analysis, in each version |
| files with an identity, all of one other analysis, or all with no analysis | these files, in each version |
| files with an identity of two or more others | none of these files, because nobody knows which one it is |

If an input is the script, the command read the input, and an output with the path is a later
version. Of the outputs, only the first one that is the script can get an edge. If that output has
an identity, it gets the edge only when no input is the script. If it has no identity, it always
gets the edge, as in each stored document. If no file is the script, there is no key, thus no entity
and no edge. The path is then on the command activity as the `inflexa:unresolvedScript` attribute.

The `used` relation to a script with an identity has `prov:role` `script`, from a command and
from a script run. The role is not in the id of the relation. Each read of the script has the
role, for example each of two parts or of two versions that the activity read. The script of a script run is the file
with the key of the saved script. The relation to a script with no identity has no role, as in
each stored document.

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
| string | plain JSON string | each attribute that no other row names, `prov:label` and `prov:type` included (the type name is a plain string) |
| boolean | plain JSON boolean | `inflexa:replaced`, `inflexa:ok`, `inflexa:modelRecorded` |
| integral number | `{"$": "n", "type": T}`, where T is the integer type below | `inflexa:size`, `inflexa:exitCode`, `inflexa:durationMs` |
| non-integral number | `{"$": "n", "type": "xsd:double"}` | none in the dialect |
| multiple values | JSON array of the encoded values | the model agent's `prov:type`, a derivation's `inflexa:source`, a script run's `inflexa:tool`, a run's `inflexa:folder`, a command's `inflexa:program`, an activity's `inflexa:askedModel`, the `inflexa:leftOut` of a record. One value is a plain value and no array |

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
| call used file | `inflexa:used-call-{callDigest}-{readKey}` |
| script run associated with agent | `inflexa:assoc-script-{scriptDigest}-{aDigest}` |
| script run used file | `inflexa:used-script-{scriptDigest}-{readKey}` |
| download informed by step | `inflexa:informed-download-{downloadDigest}` |
| download associated with agent | `inflexa:assoc-download-{downloadDigest}-{aDigest}` |
| file derived from a commit, and file with no identity derived from a download source | `inflexa:deriv-source-{fileDigest}-{digest(sourceKey)}` |
| file with an identity derived from a download source | `inflexa:deriv-source-{fileDigest}` |
| run informed by plan approval | `inflexa:informed-approval-{runId}` |
| model delegation | `inflexa:delegation-{digest(modelQn)}-{digest(responsibleQn)}` |
| model association | `{assocIdBase}-{digest(modelQn)}` |
| file generation, with no identity and no key | `inflexa:gen-{fileDigest}` |
| file generation, with an identity or a key | `inflexa:gen-{fileDigest}-{digest(activityQn)}` |
| file attribution | `inflexa:attr-{fileDigest}-{aDigest}` |
| file derived from analysis | `inflexa:deriv-{fileDigest}` |
| command used input | `inflexa:used-cmd-{runId}-{stepId}-{groupDigest}-{readKey}` |
| step used input | `inflexa:used-input-{runId}-{stepId}-{readKey}` |

`readKey` is `{fileDigest}` for a file with no identity, and `{fileDigest}-{readDigest}` for
a file with an identity.

`sourceKey` is the QName of the source entity. For a repository it is the QName of
the commit, `|`, and the path of the file in the repository. Thus two sources of
one file with no identity give two derivations.

`assocIdBase` is the agent-association id of the same activity without its
`-{aDigest}` suffix. Thus the actor association and the model association of
one activity share one base and differ in the agent digest.

With no identity and no key, exactly **one generation edge exists per file entity**. A file that a command
produced gets its `inflexa:gen-{fileDigest}` edge from the command activity. A
file that a file-tool call wrote gets the same id from its call activity. A
file that a script wrote gets the same id from its script run activity. A file
that a download wrote gets the same id from its download activity. A leaf file with
no producing activity gets the same id from its step activity. The five
authorities write the same identifier, thus re-emission merges.

For a file with an identity, and for an act with a key, `genId` is the id with the digest of
the QName of the activity. Two calls can write the same bytes to one path, and each one
generated the file. Thus the file then has one generation for each of the two. One call can
also make two activities, for example a call that writes a script and then runs it. In the
sections below, `genId` is the id that the table gives.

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
- `inflexa:deriv-source-{fileDigest}` as the id of the derivation of a file with no identity
  from its source. A document that a later kernel continues can say one derivation under this id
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

A model-driven event (`step_completed`, `command_executed`, `file_read`, `script_run`,
`files_downloaded`, and a `file_written` with the `call` authority) also appends the
model-agent statements, after the actor association of its activity:

1. the agent `inflexa:agent-model-{digest(model)}`
2. `actedOnBehalfOf(model, actor)`, id
   `inflexa:delegation-{digest(modelQn)}-{digest(actorQn)}`
3. `wasAssociatedWith(activity, model)`, id `{assocIdBase}-{digest(modelQn)}`

The model of an event is the model that **answered**. Two attributes on the activity
say more about it:

- `inflexa:askedModel` is the model that the request asked for. It is there only when
  the recorded answers show that a model answered in place of another one. An activity of
  more than one event can have more than one value, for example a step that goes on after
  a change of the configured model. A reader must read each value, and their order says
  nothing.
- `inflexa:modelRecorded` is `false` when nobody recorded which model answered: the
  `model` of the event is `null`. The event then appends no model-agent statement, and
  a writer must not put another model there. An answer that nobody recorded does not show
  that another model answered, thus `null` alone gives no `inflexa:askedModel`. The
  attribute is never `true`. It stays on an activity whose later event has a model,
  because the model of the earlier answer is still not recorded.

The payload "the model of the act" below is the model id or `null`, with an optional
`askedModel`. Each activity of such an event carries the two attributes by these rules.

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

Payload: `runId`, optional `planSummary`, `startedAtMs`, optional `folders`.

1. the run activity `inflexa:run-{runId}`, `prov:startTime` from
   `startedAtMs` under the first-wins guard, `prov:type` `inflexa:Run`,
   `inflexa:runId`, optional `inflexa:planSummary`, optional `inflexa:folder`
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
one model id or a list of model ids, and an optional `askedModel`, one model id or a list.
The list of the models is empty for a step that ended before the first reply of a model.
An entry `null` is a reply whose model nobody recorded. The step has each asked model as
`inflexa:askedModel` in one of these cases, and else none:

- a model that answered is not one of the asked models
- each reply has a recorded model, there is a reply, and one of the asked models did not
  answer

1. the step activity `inflexa:step-{runId}-{stepId}`, `prov:endTime` from
   `completedAtMs`, `prov:type` `inflexa:Step`, `inflexa:runId`,
   `inflexa:stepId`, `inflexa:status`, optional `inflexa:durationMs`, optional
   `inflexa:askedModel`, and optional `inflexa:modelRecorded`
2. `wasInformedBy(step, run)`, id `inflexa:informed-{runId}-{stepId}`
3. `wasAssociatedWith(step, actor)`, id
   `inflexa:assoc-step-{runId}-{stepId}-{aDigest}`
4. for each model that is not `null`, the model-agent statements, with
   `assocIdBase = inflexa:assoc-step-{runId}-{stepId}`

### step_reads

Payload: the step ref and the word `reads`.

1. the step activity `inflexa:step-{runId}-{stepId}` again, `prov:type` `inflexa:Step`,
   `inflexa:runId`, `inflexa:stepId`, `inflexa:reads`

The event is not a part of `step_completed`, because the writer of the end of a step does
not always know its reads. It declares the actor agent and the analysis too, although its
own statements refer to neither.

### command_executed

Payload: the step ref, the command ref, and the model of the act.

1. the command activity `inflexa:cmd-{runId}-{stepId}-{groupDigest}` with the
   command attributes and no formal time
2. `wasInformedBy(command, step)`, id
   `inflexa:informed-cmd-{runId}-{stepId}-{groupDigest}`
3. `wasAssociatedWith(command, actor)`, id
   `inflexa:assoc-cmd-{runId}-{stepId}-{groupDigest}-{aDigest}`
4. the model-agent statements, with
   `assocIdBase = inflexa:assoc-cmd-{runId}-{stepId}-{groupDigest}`
5. per output: only with an identity, the file entity with `inflexa:path`, optional
   `inflexa:hash`, and the members of the identity. Then `wasGeneratedBy(file, command)`,
   id `genId`
6. per input: the statements of a read, id
   `inflexa:used-cmd-{runId}-{stepId}-{groupDigest}-{readKey}`, then the
   resolved script edge, per the script-resolution rules. The edge to the script has its role

**The statements of a read** of a command and of a script run depend on the key of the
file:

- With no identity, the event gives `used(activity, file)` only, and it references the
  file entity by QName. The entity declaration comes from the `file_written` or
  `input_used` event for the same key.
- With an identity, it gives the statements 1 to 3 of `input_used`, with its own activity
  and its own id. In a log, this read can be the only record that names the file.

An input with the source `own` is an output of the same step. Its entity gets no
`inflexa:source`. The event references an output with no identity by QName only, because
the `file_written` event declares it.

### file_written

Payload: the file ref, the model of the act, and the generation authority (`command`,
`step`, or `call`). Only a `call` authority writes the model. A `step` authority requires the step ref. A `call`
authority requires the call ref, and the step ref is optional. A producer
must reject a `step` event with no step ref, and a `call` event with no call
ref.

Only when the authority is `call`, the producer first appends the call
activity, before the file entity:

1. the call activity `inflexa:call-{callDigest}` with the call attributes, and the
   start time when the call has one
2. only when the payload holds a step ref: `wasInformedBy(call, step)`, id
   `inflexa:informed-call-{callDigest}`
3. `wasAssociatedWith(call, actor)`, id
   `inflexa:assoc-call-{callDigest}-{aDigest}`
4. the model-agent statements, with
   `assocIdBase = inflexa:assoc-call-{callDigest}`

Every authority then appends:

5. the file entity `inflexa:file-{fileDigest}`, `prov:type` `inflexa:File`,
   `inflexa:path`, `inflexa:hash`, the members of the identity, `inflexa:size`,
   `inflexa:producer`
6. only when the authority is `step`: `wasGeneratedBy(file, step)`, id `genId`
7. only when the authority is `call`: `wasGeneratedBy(file, call)`, id `genId`
8. `wasAttributedTo(file, actor)`, id `inflexa:attr-{fileDigest}-{aDigest}`
9. `wasDerivedFrom(file, analysis)`, id `inflexa:deriv-{fileDigest}`

When the authority is `command`, the generation edge comes from the
`command_executed` event. The model id enters the document only through the
`call` authority. The other two authorities carry it and do not use it.

### input_used

Payload: the step ref and the used-input ref.

1. the read-input file entity `inflexa:file-{fileDigest}`, `inflexa:path`,
   optional `inflexa:hash`, `inflexa:source`, optional `inflexa:fileId`, optional
   `inflexa:analysisId`, `inflexa:runId`, and `inflexa:version`, no `prov:type`
2. `used(step, file)`, id `inflexa:used-input-{runId}-{stepId}-{readKey}`, with the
   facts of the read
3. only when the input names the source of a download: the source entity, and
   `wasDerivedFrom(file, source)`. Refer to `files_downloaded`

The event declares the actor agent too, although its own statements carry no
agent reference.

### file_read

Payload: the call ref, the used-input ref, and the model of the act. The event says that an agent
read a file with a file tool outside a step, for example in a chat.

1. the call activity `inflexa:call-{callDigest}` with `prov:type`
   `inflexa:FileToolRead`, its associations, and its model-agent statements, as for a
   `file_written` with the `call` authority and no step ref
2. the statements 1 to 3 of `input_used`, with the call activity and the id
   `inflexa:used-call-{callDigest}-{readKey}`

### script_run

Payload: the model of the act and the script run ref: the invocation id, the optional
key and time, the optional thread id, the optional saved script (its key, its size, and
the facts of its read), the files that the script read, the files that it wrote (key,
size), the tools that it called, and `ok`.

1. the script run activity `inflexa:script-{scriptDigest}` with the script
   run attributes, and the start time when the run has one
2. `wasAssociatedWith(scriptRun, actor)`, id
   `inflexa:assoc-script-{scriptDigest}-{aDigest}`
3. the model-agent statements, with
   `assocIdBase = inflexa:assoc-script-{scriptDigest}`

Only when the payload holds the saved script:

4. the file entity of the script, `prov:type` `inflexa:File`,
   `inflexa:path`, `inflexa:hash`, the members of the identity, `inflexa:size`,
   `inflexa:producer` `file_tool`
5. `wasAttributedTo(script, actor)`, id `inflexa:attr-{fileDigest}-{aDigest}`
6. `wasDerivedFrom(script, analysis)`, id `inflexa:deriv-{fileDigest}`
7. `used(scriptRun, script)`, id `inflexa:used-script-{scriptDigest}-{readKey}`,
   with the facts of the read, and the role of a script

For each file that the script read, in payload order:

8. the statements of a read, id `inflexa:used-script-{scriptDigest}-{readKey}`. Refer
   to `command_executed`

For each file that the script wrote, in payload order:

9. the file entity, `prov:type` `inflexa:File`, `inflexa:path`,
   `inflexa:hash`, the members of the identity, `inflexa:size`, `inflexa:producer`
   `script`
10. `wasGeneratedBy(file, scriptRun)`, id `genId`
11. `wasAttributedTo(file, actor)`, id `inflexa:attr-{fileDigest}-{aDigest}`
12. `wasDerivedFrom(file, analysis)`, id `inflexa:deriv-{fileDigest}`

A read keys into the shared file space, thus a read of a run output resolves to the
entity that the run generated. The script entity has no generation edge: the agent wrote the code
in the call itself.

### files_downloaded

Payload: the model of the act and the download ref: the invocation id, the optional
key and time, the optional thread id, the optional step whose agent asked, and the files
that the download wrote (key, size, source).
The source is one of these:

- a URL
- a URL and the accession that publishes it
- a URL, and the name and the version of a dataset
- the host, the repository (`<owner>/<repo>`), the commit SHA, and the path of
  the file in the repository

1. the download activity `inflexa:download-{downloadDigest}` with the download
   attributes, and the start time when the download has one
2. only when the payload holds a step ref: `wasInformedBy(download, step)`, id
   `inflexa:informed-download-{downloadDigest}`
3. `wasAssociatedWith(download, actor)`, id
   `inflexa:assoc-download-{downloadDigest}-{aDigest}`
4. the model-agent statements, with
   `assocIdBase = inflexa:assoc-download-{downloadDigest}`

For each file that the download wrote, in payload order:

5. the file entity, `prov:type` `inflexa:File`, `inflexa:path`,
   optional `inflexa:hash`, the members of the identity, `inflexa:size`,
   `inflexa:producer` `download`
6. `wasGeneratedBy(file, download)`, id `genId`
7. `wasAttributedTo(file, actor)`, id `inflexa:attr-{fileDigest}-{aDigest}`
8. the source entity: the commit entity for a repository, else the download
   source entity
9. `wasDerivedFrom(file, source)`, with the id of "Relation identifiers", and with
   `inflexa:repositoryPath` for a repository
10. `wasDerivedFrom(file, analysis)`, id `inflexa:deriv-{fileDigest}`

An `input_used` whose input names the source of a download writes the
statements 8 and 9 after its own statements. Thus a document with no
`files_downloaded` of the file still names its source, and a document with the
two holds one source entity and one derivation.

### The session and report family

Nine members record a started session and the acts on its report document.
Each one carries the model of the act, but a `session_created` has none when a person
opened the session. Each one mints one lifecycle action activity,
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
3. the SAME action activity again, with the attributes from the table, the optional
   `inflexa:askedModel` and `inflexa:modelRecorded`, and with **no** formal time. Both time slots hold the model clock already, and a
   second stamp is a merge hazard.
4. only with a model id that is not `null`: the model agent and its delegation, per the model-agent
   statements above
5. only with a model id that is not `null`: `wasAssociatedWith(action, model)` — anonymous. An action takes a fresh id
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

## The filter of the texts

The delta of a log entry passes a filter that the host gives. A log entry is permanent, and only
the host knows if a text can hold the name of a person. A document of `applyProvEvent` passes no
filter.

Each key of a delta holds a fact, a name, or a text. `src/keys.ts` has the table of all keys, and
these keys hold a text:

| Record | Keys with a text |
|-|-|
| analysis | `inflexa:name`, `inflexa:slug` |
| run | `inflexa:planSummary` |
| command | `inflexa:command`, `inflexa:args` |
| call that wrote the script of a template | `inflexa:templateLabel`, `inflexa:templateSettings`, `inflexa:templateOverrides` |
| `inflexa:SetReportTitle` action | `inflexa:title` |
| download source | `inflexa:url`, `prov:label` |

The `prov:label` of each other record is a name or a fact. The name of a file, a script, a step,
or a program is a name, and each log keeps it. The id of a template is also a name. Its label is a
text, because a person or an agent writes the label of a custom template as a free title.

The filter reads the merged records of one event, after `unified()`:

1. The filter keeps a text or leaves it out. It changes no text. If a key has more than one
   text and the filter leaves one of them out, the key goes with all its texts.
2. A record that had a text gets `inflexa:phiFilter`, the version of the filter, also when the
   filter kept each text.
3. A record that lost a text gets `inflexa:leftOut` with each absent key, sorted by its UTF-16
   code units.
4. A record that had no text gets none of the two.

No QName and no relation id of a delta comes from a text. Thus two filters give the same records
and the same relations. A producer must refuse the event in these cases:

- A record has a key that is not in the table, or a `prov:label` and no type. The same is true for a
  `prov:label` on a record with a type that is not `prov:Person`, `prov:SoftwareAgent`, `inflexa:Model`,
  `inflexa:RepositoryCommit`, or `inflexa:DownloadSource`.
- A file with no identity has a download source, because its QName has the digest of the address.
- The version of the filter does not have its form. This also applies to an event with no text.

A document can hold the entries of two filters. Then one record can have more than one
`inflexa:phiFilter`, and it can have a text and also the key of this text in `inflexa:leftOut`.
A reader shows the text when it is there. Else it says that the host left the text out.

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

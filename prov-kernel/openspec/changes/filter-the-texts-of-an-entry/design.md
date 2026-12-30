# Design

## Context

The harness keeps one entry for each provenance event, and the kernel makes the content of the entry: `applyProvEventDelta` turns an event into a PROV-JSON delta. The harness stores the delta, signs it, and sends it to the log. No host has a log yet.

A local host keeps each text, because only the person of the machine works there. A managed host keeps none at the start: its agents read data of persons, and nobody can take a name out of a permanent entry. The rules can change later, without a change in the harness.

The documents that the hosts store today come from `applyProvEvent`. They are signed, and a later kernel continues them. Thus their bytes must stay.

## Goals / Non-Goals

**Goals:**

- One table is the only source for what a key holds. A forgotten key is an error of the compiler, and not a leak.
- The filter gets each text, also a text that a later event adds. No code has to remember to call it.
- An entry says what is absent and which rules decided it.
- The chain of an analysis stays complete with no text: which command, which script, which files, which programs.
- No name of a record comes from a text.

**Non-Goals:**

- To change a text, or to filter the name of a file. The answer of a rule is `keep` or `leave-out`.
- To split a shell line. `inflexa:command` and `inflexa:args` are both texts.
- The source of the list of the programs. It comes from the hook of the sandbox in a change of its own. This change gives the list a place.
- The harness. It gives the filter of its host after the next release of the kernel.
- Less regex in the PHI audit.
- The role and the programs in the lineage model. No reader shows them yet, and the document holds them.

## Decisions

### The filter works on the keys of the delta, and not on the events

Each event becomes key-value pairs in one place, `applyProvEventDelta`. A filter of the events needs a list of the text fields of each event, and one text can go to two keys: the address of a download is in `inflexa:url` and in `prov:label`. After the serialization, each key of each record passes one walk.

- The filter is a required parameter, before the optional `names`. Thus a caller that forgets it does not compile.
- `applyProvEvent` has no filter. It writes into a document of a host, and no log reads it.
- The walk refuses a key that is not in the table, with `prov_apply_failed`. The types find such a key first. The walk finds the one that comes past them, for example a key that the code computes. The error does not give the key, because such a key can be a text.

### One table: `PROV_KEYS`

Each line has `holds` (`fact`, `name`, or `text`) and an optional `form`, which the PHI audit reads. `prov:label` has one class for each `prov:type`, because it holds an address on the source of a download and a name on each other record. A record with two types takes the strongest class. A label on a record with no type, or with a type that has no line, is as a key with no line: it does not compile, and the walk refuses it.

- `TextKey` is each key whose line has a text. `PhiFilter["decide"]` has each `TextKey` as a required field, thus a new text key breaks the build of each host with its own rules.
- `Attributes` is the type of the attributes of a builder. `Statements` is a `ProvDocument` whose methods take only `Attributes`. A `ProvDocument` is one, thus no code runs for it, and no builder changes its form.
- A text has the type `ProvText`: a `string` with an optional mark. Each plain `string` is one, thus no caller of today changes. A fact, a name, and each part of a digest take only a string with no mark. Thus `digest(source.url)` and `"inflexa:path": source.url` do not compile. A template text loses the mark, thus the compiler finds only the direct use. A test finds each other one.

### What a rule can answer

Only the exact answer `keep` keeps a text. A rule that throws, that is absent at runtime, or that gives another value leaves the text out. The error of a rule goes nowhere, because its message can hold the text. When a key has more than one value, the key goes when one of them goes: `inflexa:leftOut` names keys, and a list with a hole looks complete.

### The marks are on the record that has the text

`inflexa:phiFilter` is on each record that has a text before the filter, also when the filter leaves nothing out. `inflexa:leftOut` names the absent keys in their sorted order. They are not beside the delta, because the predicate of an entry is closed, and a field there is a new format for each verifier.

The version has a form: 1 to 100 characters of `A-Za-z0-9._+-`. The kernel refuses each event of a filter with another version, also an event with no text, thus a wrong version shows with the first event.

### The names of a download

For a file with an identity, the source is `inflexa:source-{fileDigest}`, and the link to it is `inflexa:deriv-source-{fileDigest}`. A commit keeps its name and its link, because they come from names only.

- Two files from one address have two source records. This is the cost of a name with no text.
- One version of one file that came from two addresses has one source with the two addresses. Each value is true, but the link between an address and its accession is lost. The path of a downloaded file has the host and the folder of the address, thus this needs two addresses that differ only in the rest, for example in a query.
- A file with no identity keeps the name from the address, because the stored documents have it. The delta of such a download is refused: the rule of the log has no exception. The recorder gives each file an identity, thus no event of it is refused.

### The role of the script

`prov:role` `script` is on the `used` relation from a command, or from a script run of a chat, to the script. The name of the relation does not change, thus a file that is the script and also an input stays one relation. The source is `scriptPath`, which the hook of the sandbox gives, and not the text of the command. Only a script with an identity gets it.

### The programs

`ProvCommandRef.programs` is a list or `unknown`, and `inflexa:program` has each name one time. It has the form of `folders` of a run: an empty list is `none`, and an absent field is no attribute. A name has 1 to 255 characters, no `/`, and no control character. A file system permits 255 bytes, thus each real name passes. The words `none` and `unknown` are a status only when they are the only value. Thus a command whose one program has such a name reads as the status, and this is accepted.

### The lineage model says what is left out

A call with no settings gives `settings: []`, which says that the template has no settings. Thus the nodes of an analysis, a file, and an activity get `leftOut` from their record. After a change of the filter, two entries can describe one source. Then the record can have a text and also its key in `leftOut`. A reader shows the text when it is there.

### Alternatives

- **A list of event fields that hold a text.** Rejected: the second copy of an address got past it.
- **A filter that gives another text.** Rejected: it can hide too much or too little, and nobody can see that it changed a value.
- **A fixed word in place of the text.** Rejected: a command can have this word, thus an entry can lie.

## Responsibility map

`file:line` is the place at the end of the change. The reviews add the ids of their findings.

| # | Rule | Place | Test | Findings |
| --- | --- | --- | --- | --- |
| P1 | One table says what each key holds. No other list of keys exists | `PROV_KEYS` | each key of each delta is in the table, and each key of the table is in a delta or in a list with its reason | |
| P2 | A new key with no line in the table does not compile | `Attributes`, `Statements` | `@ts-expect-error` for a key and for a label with no line | |
| P3 | A new text key breaks the build of a host with its own rules | `PhiFilter` | `@ts-expect-error` for a filter with one rule too few | |
| P4 | Nothing passes beside the filter | `applyProvEventDelta` | a marker in each text of each event, and a filter that leaves all out: the marker is in no part of the delta | |
| P5 | A delta has no key that is not in the table | `filterTexts` | a delta with an unknown key gives `prov_apply_failed`, and the error does not have the key | |
| P6 | No value changes | `filterTexts` | `keepAllTexts` gives each text byte for byte. No fact and no name differs between two filters | |
| P7 | A rule that fails leaves the text out | `filterTexts` | a rule that throws, that is absent, and that gives another value | |
| P8 | A record with a text names the filter and the absent keys | `filterTexts` | the two filters, a record with no text, a text with two values | |
| P9 | No name comes from a text | `appendDownloadSource`, `filterTexts` | two events that differ only in their texts have the same names. A download with no identity is refused | |
| P10 | A text in a digest or under the key of a name does not compile | `ProvText`, `Attributes` | `@ts-expect-error` for each of the two | |
| P11 | The version has its form | `applyProvEventDelta` | an empty version, one with a space, and one that is too long | |
| P12 | Names stay | `PROV_KEYS` | P6, with the filter that leaves all out | |
| P13 | The link to the script has the role | `appendCommandExecuted`, `appendScriptRun` | a script that the command read, one that it wrote, one of another analysis with the same path, one that nobody knows, one of a script run | |
| P14 | The programs have a place | `appendCommandExecuted` | a list with a name two times, an empty list, `unknown`, no field, a wrong name | |
| P15 | The audit takes its keys from the table | `phi_audit.ts` | its tests of before, with no change | |
| P16 | A stored document does not change | the condition on `identity` | `golden-document.json`, and the tests of a host with a stored document | |
| P17 | The fold and the verifier need no change | none | no diff in `fold.ts`, and none in a published vector | |
| P18 | A reader sees that a text is left out | `lineage.ts` | a call with settings that are left out | |

### The names, and what goes into them

| Name | Parts | A text? |
| --- | --- | --- |
| `analysis-`, `run-`, `step-`, `agent-user-`, `agent-anonymous`, `agent-system` | the ids of the analysis, the run, the step, and the person | no |
| `file-`, `attr-`, `deriv-`, `gen-` | the analysis, the path, and the version of the file, the activity, the agent | no |
| `cmd-`, `call-`, `script-`, `download-`, and the relations of each | the key of the call | no |
| `used-` | the activity, the file, and the facts of the read | no |
| `agent-model-`, `delegation-` | the model, the agent | no |
| `report-`, `report-version-` | the thread, the version of the report | no |
| `action-` | the host gives it | not from the kernel |
| `commit-`, and `deriv-source-` of a commit | the host, the repository, the commit, and the path | no |
| `source-`, `deriv-source-` | the file | no, after this change |

### Access

| Caller | Action | Answer |
| --- | --- | --- |
| The kernel | gives one text to a rule of the host | synchronous, in the process. The transaction of the act can be open, thus a rule must be fast and local |
| A reader of the log | reads a text that is left out | not possible |

### Copies

`inflexa:phiFilter` is a copy of the version at the time of the entry. Nothing changes it.

### Concurrency

The filter has no state. Two versions of a host can filter one event at one time. The log keeps the first entry, and the names of the two are equal.

## Risks / Trade-offs

- [A fact or a name holds a text that nobody expected, for example the name of a script with the name of a person] → accepted. The user decided that names stay. The table is the one place to change.
- [Two runs that differ only in their settings look the same on a host that keeps no text] → accepted. The fingerprints of their results differ.
- [The walk costs time for each event] → measured with a command of 10,000 files, before and after. The numbers are in the pull request.
- [A caller gives the old form of `applyProvEventDelta`] → the harness is the only one, and it pins a published kernel.

## Questions for the user

None. The decisions of 2026-12-30 answer each one.

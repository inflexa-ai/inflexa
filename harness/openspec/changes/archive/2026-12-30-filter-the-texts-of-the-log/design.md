# Design

## Context

The kernel has one table that says what each key of a document holds: a fact, a name, or a text (`PROV_KEYS`). `applyProvEventDelta` takes a `PhiFilter`, which has a version and one rule for each key with a text. A record with a text names the version and the keys that the filter left out. This change gives the filter of the host to the kernel, and it takes each text out of the names that the harness makes.

## Goals / Non-Goals

**Goals:** the host decides which texts its log keeps. A text that is left out is in no part of an entry: no value, no key, no name of a record, no `eventId`, and no `scope`. A log with no texts still shows which file a command ran.

**Non-Goals:** a rule about personal data in the harness. The list of the programs of a command. A change of the records that a host gets through `ArtifactRegistry`. A replacement for a part of a text, or for the name of a file.

## Decisions

### The recorder gives the filter to the kernel and reads nothing of it

`entryOf` makes each entry, and it is the only caller of `applyProvEventDelta`. Thus one parameter is enough. The filter runs before the insert, thus the store never has a text that the host left out.

The start of the recorder applies the filter to an empty delta. The kernel examines the version there, thus the harness has no copy of its form. A host can take the version from its build, and a build that does not set it is a defect that shows at the start. *Alternative:* no check. Then each fact becomes a gap with a log line, and no later version can repair the entries.

### The secrets go out first

`entry-text.ts` takes the secrets of a listed form out of a text before the kernel gets it. Thus a rule of a host never sees such a secret, and a host that keeps all texts still has none. The address of a download is one of these texts. The ledger of the downloads removes only the user, the password, and the credentials that a parameter names (`shownUrl`). A token in the path, or a parameter such as `pass`, stays there, and an entry is permanent.

An address is under two keys, `inflexa:url` and the label of its source. The rule of each key decides alone, thus a host that leaves addresses out needs the two rules. The compiler asks for each one.

### A text costs no fact

The kernel refuses an event with half of a surrogate pair, because two names can then become one. It examines the event before the filter, thus also a text that the filter leaves out would cost the fact. `cutAt` is the last function of each text, and it puts U+FFFD in the place of such a half. An id and a path stay as they are, and the kernel refuses them.

The removal of the secrets runs in the function that makes the event. Thus an error there is a gap, the same as an error of the host or of the kernel.

### The name of a download comes from its files and its request

The name had the key of the request, which holds the address. The name now has the call, the position of the request in the call, the paths, and the versions. The position is no text, and a replay of the call gives the same one. It is necessary: a file that is at the target already is a success (`targetHolds`, `src/tools/downloads/download.ts:415`), thus two requests of one call can place one version of one file. A request that placed no file makes no fact.

*Alternative:* a hash of the address with a secret of the host. It hides the address, but then the same fact has another name on another host, and the name of a fact is permanent.

### The script of a command, also outside its own analysis

`execute_command` finds the script as a word of the command line, and the hook confirms it as a read. Until now the word had to be below the folder of the own analysis. The fact needs only the confirmation. Thus the act of the command has the path of the script in the form of a read of the capture: relative to the analysis, or absolute outside it. The facts of the step then take the name of the read at this path, because a file of another analysis has a path below that analysis. A path with no place, for example `/usr/lib/x.py`, is no file of the log and no script.

The entry has only the path of its script, and files of two analyses can have one path. Then the kernel takes the one of the own analysis, else none. Thus the fact of a script of another analysis has the path of the capture when an input or an output of a different analysis has the path too. The kernel looks at the same two lists.

The records for `ArtifactRegistry` get only a script of the own analysis, as before.

The entry has a shell line as one text. `execute_command` reads its words only to find a path that the hook then confirms as a read. The programs come from the hook of the sandbox and not from the words of the line, thus each command says `unknown` until inflexa#1407.

### No digest of the host

The option existed for a host whose analyses have a document already. No old document goes into a log with it, thus the option has no use. A digest of a host could also give a name that shows a text.

## The responsibility map

The rows of the archived designs of `provenance-recorder` stay. These rows are new.

| # | Rule | Place | Test | Findings |
| --- | --- | --- | --- | --- |
| H1 | A host with a log and no filter does not compile | `ProvenanceLogOpts`, `src/provenance/recorder.ts:80` | `@ts-expect-error` for a log with no filter | |
| H2 | A text that the host leaves out is in no part of a row | `entryOf`, `src/provenance/event-map.ts:179`, and `rowOf`, `src/provenance/recorder.ts:191` | A marker in each text of each fact, and a filter that leaves all out. No column of a row in Postgres has the marker | |
| H3 | A host that keeps all texts has each text, with no secret of a listed form | `entryOf`, `src/provenance/event-map.ts:179`, `readOf`, `src/provenance/event-map.ts:440`, and `src/provenance/entry-text.ts` | The same facts with `keepAllTexts`. Each marker is in the delta. The same facts with a password, and with a token in a path, in each text: no entry has it | C3, K9, K14 |
| H4 | No name comes from a text, with each filter | `mappedOf`, `src/provenance/event-map.ts:201` | Two facts that differ only in their texts have one `eventId`, one `scope`, and the same names of records, with the two filters | |
| H5 | A text of a fact as a direct argument of `hashOf`, `setOf`, or `idText` does not compile | `Named` and `idText`, `src/provenance/event-id.ts:11` and `:28`, and the texts of `ProvFact` | `@ts-expect-error` for the hash of a text and for a text as an id. A template string or a method of a text gives a plain string, and the compiler does not see it. The address of a download, the settings, and the reasons come from a schema and are plain strings, thus the test of H4 is the proof for each of these | K11 |
| H6 | A wrong version of the filter stops the start | `createProvRecorder`, `src/provenance/recorder.ts:177` | An empty version, one with a space, one with 101 characters, and `undefined` | K8, K16 |
| H7 | A changed filter changes only new entries | `insertProvEvents`, `src/state/prov-events.ts:77`, no change | One fact with two filters: the first row stays, and the second one is no error | |
| H8 | The harness holds no rule about the texts | `recorder.ts` and `event-map.ts` read no field of the filter | Review | |
| H9 | A command names the first word of its line that ends like a script when a hook reports that the command read it, at each place that the log can name. When two analyses have the path, the entry never names the wrong file. The limits are in the spec | `nameOfScript`, `src/execution/step-facts.ts:141`, and `scriptPathOf`, `src/tools/workspace/execute-command.ts:86` | A script of the own step, of another step, of another analysis, and of the project. A script outside each place, one that only the watch saw, and one that nobody read. A script whose path a read file of the own analysis or of a third one has too, and one whose path an output has. A script of the project and one of another analysis through `keepStepFacts`. A path in quotes | C1, C2, C17, T2, K2, K4, K5, K6, K10, K13, R1 |
| H10 | The records for `ArtifactRegistry` do not change | `feedExecFrame`, `src/provenance/exec-frame.ts:93` | A script outside the analysis: the record has none, and the act has its path | K3 |
| H11 | Each command says that its programs are not known | `mappedOf`, `src/provenance/event-map.ts:280` | The delta of a command | |
| H12 | Two requests of one call are two facts, also when they place one version of one file | `mappedOf`, `src/provenance/event-map.ts:350` | The set of all facts with two requests: each fact has its own `eventId` | K1 |
| H13 | A text costs no fact, and its error stops no act | `cutAt`, `src/provenance/entry-text.ts:98`, and the function `event` of each fact in `mappedOf` | Half of a surrogate pair in each text of each fact, with the two filters. A text that throws, in the line and in the arguments of a command, in the template of a file of a step and of a turn, and in the address of a download | T1, C18, K7, K12 |

**Access:**

| Caller | Action | Answer |
| --- | --- | --- |
| The kernel | Calls a rule of the host with one text | In the process, in the transaction of the act when the act has one. The text has no secret of a listed form |
| A reader of the log | Reads a text that was left out | Not possible. The entry names the key only |
| The diagnostics of the host | A rule that throws | No line, because its message can hold the text. The entry has the key in `inflexa:leftOut` |

**Copies.** The version in an entry is a copy of the version of the filter at that time. Nothing changes it.

**Concurrency:**

| Two at one time | Result |
| --- | --- |
| Two versions of a host keep one fact | The first row stays, with its version. The second insert adds nothing, and it is no error |
| A row that waits for the log, and a host with a new filter | The row keeps its delta, because the recorder never makes it again |

## Risks / Trade-offs

- [The words of a shell line do not always show the script: quotes, a `;`, a `cd`, or an earlier word such as `/opt/env.sh`] → its command names no script, and in a log with no texts the script looks like data. inflexa#1407 takes the script from the arguments that the sandbox reports. No host starts a log before the image of inflexa#1407, thus no permanent entry has this gap. *Alternative:* a better reading of the words here. It stays a guess, and inflexa#1407 replaces it.
- [`cat de.R` gives the role `script` to a file that nobody ran] → the same change decides the role from the programs.
- [Two runs that differ only in their settings look the same in a log with no texts] → the user accepted it. The fingerprints of their results differ.
- [A file name can hold the name of a person] → each log keeps it. It is the decision of the user, and a later plan can change it.
- [A step from before this version has no path for a script outside its analysis] → its command has no script. No host has a log, thus no entry has this gap.

# Design

## Context

`turn_file_read` and `script_run` exist in `event-map.ts` and have no caller. A read tool gives its reads in its call record only for a step, and the collector of the step takes them after the reply. `nameReads` in `execution/step-reads.ts` gives each read of a step its name, from the tables and the host.

`runLoop` has these callers in production: the turn of a chat thread (the chat and the report session), the body of a sub-agent (the planner and the analogy), the turn of a run agent, the step, and the profiler of a source folder.

## Goals / Non-Goals

**Goals:** each file whose content an agent outside a step got has an entry, or a reason. Each script of a chat has an entry with its files. One file has one name for each reader.

**Non-Goals:** the facts of a report (the next change). The range and the digest of the reads of a tool in a step: the record of the host tells what the step received, and a part of one tool would say too little. A change of the old provenance.

## Decisions

### A tool says what it read, and the loop keeps it

A read tool gives its reads in its call record, in each agent. `settleCall` runs each call through `turnFiles.ofCall`, which keeps the reads before the call gives its result. The turn of a thread and the turn of a run agent give `turnFiles`. A sub-agent gets it with the loop options that the assembly gives to each child. The step does not, because it has its collector. The profiler works for a source folder and for no analysis, thus no log has a place for its reads.

A tool of the data reader gives its reads through `onRead`, which its questions need, thus a tool that forgets it does not compile. A tool that opens a file in its own way can still forget its record. Thus a test names each tool of the chat, the report session, the planner, and the run agent as one that gives the content of a file or as one that gives none, and a new tool in no list fails it.

A write keeps its fact at its place, because a lost call can leave a file. A read leaves nothing: when a stop or a crash loses the call, the agent got no content, or the recovery reads again. Thus the record of the call is enough.

*Alternatives:* a wrapper around the tools of each agent needs one more line for each new tool and each new agent. A fact at `ReadAccess` knows each open, but not if the agent got something: a search opens each file of a folder and gives the lines of some.

### The start of a reader is a time of the database, from before the bytes

An output of a run has its short name only when its step ended before the reader started. `completed_at` and the leases have the clock of the database, and the start of a call has the clock of the host. Thus `ofCall` asks the database for its time before the tool runs. *Alternative:* `clock_timestamp()` minus the measured duration, in one question after the read. The delay of the question makes the start too late, and then a step that ended during the read counts as ended before it. The name is permanent, thus the other question is worth its time.

The question waits before the tool, thus a stop can come during it. `ofCall` gives the signal of the call to the question, and it throws the reason of the stop before the tool starts. The questions after the tool do not take the signal: the agent or the script got the content, thus the entry must have its names.

A tool that starts a workflow runs in the body of its workflow, where the order of the calls must stay. It reads no file, thus it goes past `ofCall`.

### One function gives the names

`read-names.ts` gets the place of a path, the questions to the tables, and `decide` from `step-reads.ts`. A step adds what only a step has: the record of the host, the versions of the paths of its commands, its lease, and its own folder. A turn has none of these: it asks the host only for the analyses whose output folders hold a path in a source folder. The reader of an unidentified read is the key of the call.

The row of a file that a chat wrote has no version before the host stored the file, and a host with no storage of its own never gives one. Thus a read of the whole file whose SHA-256 is the one of the row proves that its version has the bytes of the row. The name of a version comes from all reads of the reader: `evidenceAbout` gets each whole read, and then each read of that version has the name of the row, also a read of a part and a command of the same step. Two whole reads of one version with two contents prove nothing. The host selects the scheme of its digest, thus only a tool gives a SHA-256 of the file. A reader with no whole read of such a file gives it the version of the host until its row has one.

### A script with a scratch directory is one entry

The chat and the report session save each script in the scratch directory of the session.

`script_run` holds the reads of the nested calls, thus they have no entry of their own: one read is one fact. The script asks for its start one time, before its first call, and a nested call asks nothing. It is kept at the end of the script, after the writes that it started and before a stop goes on. The entry names each file that the script derived, also one that it did not wait for: the end of the write gives the file to the entry, and not the end of its nested call, which a script can leave before. A nested `write_file` has its own entry, and its call id (`c1:2`) names the script. `script_run` does not name that file again.

Each such script has an entry, also one that read and derived nothing: the saved script is a file of the analysis, and no other entry names its maker.

A script of an agent with no scratch directory is not saved, and it derives no file through the scratch. There each nested read is a fact of its own call. The facts are kept together at the end of the script, in the same way and with the same start.

### The digest is over the bytes on the disk

`readFile` gives the part that it read: no range for a whole file, else the first and the last byte, and the SHA-256 of the bytes. The text for the model is another text, because a line end can change. The digest is computed one time, and the hash of a file of an analysis in the old records is the same value.

## The responsibility map

The rows of the archived designs of `provenance-recorder` stay. These rows are new.

| # | Rule | Place | Test | Findings |
| --- | --- | --- | --- | --- |
| X1 | Each file whose content an agent outside a step got has one `turn_file_read` before the call gives its result, or it is in the `script_run` of its script. No list of tools or agents decides it. A call that can have no fact starts no tool. A tool that starts a workflow goes past `ofCall`, thus it gives no content of a file. A record with its reads in another form fails the call | `ofCall` in `turn-files.ts`, `settleCall`, `run-script.ts` | The chat, the report session, the planner, and the run agent, each with one read, through the assembly. A script in the background. Each tool of these agents is in a list of `unlistedToolsOf`. A call with no turn. A record of another form | K7, T3, T4, T9 |
| X2 | Each tool that gives the content of a file gives its reads with version and size: `read_file`, `grep`, `read_file_regions`, `draw_file_region`, `look`, `show`, `render_template`, `read_table`, `read_pdf`, `list_archive`, and `measure_*` | the record of each tool. `onRead` of `DataReaderCallDeps` is a required member | One test for each tool. `look` and `show` of a file of the data reader | K6, K8, K9 |
| X3 | One file has one name, for its maker, for a step, and for a turn, by each of its paths. One reader (a step, a script, or a call of a turn) gives one name to one version of a file, whichever of its reads proved it. The limit: before the host stored a file of a chat, a reader gives it the version of the host when its tools did not read the whole file, when a tool says only the pages of it (a PDF), or when the file was written again before the reader ended, because the row has only the last bytes. A version stands for the content of a file. When a host gives one version to two contents, and one call reads each of them whole, the entry has only the last digest, and its name comes from this digest | `evidenceAbout` and `decide` in `read-names.ts`, `wholeDigestOf`, `fileOf` | One output read by a step, by a chat at its path in the analysis, and at its path in the index root. A file that a chat wrote with its real tool, read by a chat and by a step before the host stored it. The digest of a part speaks for no file. A whole read and a part, in each order, in a call, in a script, and in a script that is not saved. A tool and a command of one step, and the record of the host. A `look` that reads the whole table and then asks the data reader. Two versions, and two contents of one version | K1, K14, C24, D10, D11, D17, T8 |
| X4 | An output has its short name only when its step and each of its leases ended before the call started, by the clock of the database, asked before the first byte. The start of a nested call is the start of its script. The exception: the sweep deletes the row of a released lease after 5 minutes. When a release failed and came during a call that lasts longer, the lease counts as ended before the call | `ofCall`, `queryReadEvidence` | A step that runs, one that ends during the read, one that ended in the same turn before the read. A host clock that is wrong. A session with another form of a date and another time zone | D5, D8, D12, D13, D14, K15 |
| X5 | A read that nobody can identify is an entry with its reason and the key of its call | `decide` | No version. Two calls that read one such path: two files | |
| X6 | No entry for a search with no match, a path that the reader must not see, a file that is not there, or a refusal that gives only the size of a file. A call that fails after its read has one, because its reason can name the columns of the file. A step has this read too, from a call of its agent and from its script. A tool that throws gives no content of a file | the record of each tool, `runNestedCall` in `run-script.ts` | Each of them. A wrong column in a script of a step | C5, C18, K12 |
| X7 | A question that decides a name, with no answer or with none in 30 s, gives the reason `no-answer`. With no start, only an output of a step has this reason, because no other name needs the start. The question about the downloads adds the source of a file only, thus its failure leaves the source out. The tool gives its result. A call waits for a silent database 30 s before the tool and 60 s after it at the most, and then as long as each other write of the turn. A script waits 60 s before it starts, because its call and the script each ask for a start | `answerOf` and `decide` in `read-names.ts` | The tables fail, the host fails, the host does not answer, the database does not answer. No start, and a file of a chat | D3, D4, D7, C16 |
| X8 | Each script of a chat and of a report session has one `script_run`: the script with the role "script", each read, each derived file, the tools, and the result. It comes after the writes of the script, and before the end, a stop, and a failure of the host go on | `ofScript` in `turn-files.ts`, the end of `run-script.ts` | A script that reads and derives, one with no file, a failed one, a stopped one, one that meets an outage, one with a derived file and no `await`. A table of a report whose record of its derivation fails | K19, C1, K3 |
| X9 | A nested read of a script with no scratch directory is a `turn_file_read` of its own call. It is kept at the end of the script. A read that ends after the script gave it nothing, thus it has no entry | `ofScript` in `turn-files.ts`, `trackCall` in `run-script.ts` | A script of the planner with two reads. A read that ends after its script | K4, K10, K17, D6 |
| X10 | A read says the part that the tool read for its answer, and the SHA-256 of its bytes on the disk. A search reads more than the lines that it gives. A PDF says its pages, and no page after its end. A read of the data reader says neither | `contentOf` in `filesystem.ts`, each tool | A file with `\r\n`: the first 10 lines have the digest of `head -n 10`, and the last 5 the one of `tail -n 5`. A cut file. Pages 2 to 4 of a PDF. A page after the end of a PDF, alone and after a read of the first page | C15 |
| X11 | A second run of a call keeps the first entry. A script that derives other files in its second run keeps another entry. A second run with the same derived files and other reads keeps the first entry, thus the log does not have the reads of the second run. In each case the gap of `saveScript` says that it ran two times. Two versions of a file in one script are two reads. The exception: two reads with the reason `no-answer`, the same part, and no digest are one, because the entry has no received version of such a read. The data reader and the pages of a PDF have no digest. The host can give no answer about the folders in the first run. Then a crash comes, and the second run gets the answer. The log has two entries: the first one has the reason `no-answer`, and the second one has the name | `eventId` in `event-map.ts`, the version in the key of `turn-files.ts` | A read that runs again after a change of the file: one entry. One call that reads two versions of a file: two entries, also when nobody can name the file. A script that runs again with the same files, and with other ones | C2, C14, C25, K5 |
| X12 | With no log: no question more, no wait, no other result. Each read of a tool has its digest also with no log: 24 ms for 64 MiB, the largest read | `turnFiles` is `undefined` | The tests of today | C4, K11, K16 |
| X13 | A run agent whose run has no chat has its reads in the scope of the run | `InTurn` in `event-map.ts`, `turnCallOf` | A run with no thread | |
| X14 | A stop during a question of the log starts no tool, in the loop and in a script. A script that is saved has its entry after the stop too | `ofCall` in `turn-files.ts`, `runTool` in `run-script.ts` | A question for the start with no answer, then a stop: the tool does not run, for a call of the loop and for a script with and with no scratch directory | D1 |

W6 of the archived design has more conditions, because an earlier run of the call can have moved each file (`land` in `download.ts`). A conflict does not end the look at the places of the others. An error of the disk at a place or at the folder ends the look and is a gap, because nobody knows whose file is there. The agent gets the first conflict, or the error of the disk. The test: a conflict and an unreadable file, at the first file and at the second one, with and without the other file from an earlier run (C17, C21, C22, K18, K19, K22, D15, D19, D20, T6).

**Access.** The entry has the opaque user id of the session. The reader got the content through `ReadAccess`, which decides each read. The questions of the names give no content to the agent. The path can hold what a person wrote, as each name in the log.

**Copies.** None. The start of the reader lives in the call. No state in memory decides a fact.

**Concurrency.**

| Pair | Result |
| --- | --- |
| A read and the step that writes the file | The step did not end before the start of the read, thus the read has the version of the host |
| A read and a change of the file | The version comes with the bytes from one open file |
| Two calls that read one file | Two entries, one name |
| A script and its late write | The entry of the script waits for the write |
| A stop and the entry of a script | The entry is kept first |
| A stop and the question for the start | The question ends, and the tool does not start |

## Measurement

A host with a log, Postgres in a container on the same machine as other test runs, 1,000 outputs of 10 steps. The time that the log adds to a call:

| Call | p50 | p95 |
| --- | --- | --- |
| A call that reads nothing (the question for the start) | 0.3 ms | 0.7 ms |
| A call with one read | 6 ms | 14 ms |
| A search that gives lines of 50 files | 22 ms | 32 ms |
| A script with 100 reads | 22 ms | 32 ms |
| A script with 1,000 reads | 48 ms | 60 ms |

The question about the outputs on a database of the size of production (1,000,000 outputs, 200,000 steps, 1,000 leases, warm cache). It uses one index scan of the outputs and one of the steps for each place, and one scan of the leases for each page:

| Places | Buffers | p50 | p95 |
| --- | --- | --- | --- |
| 1 | 21 | 2.4 ms | 6.6 ms |
| 50 | 413 | 3.4 ms | 5.7 ms |
| 1,000 | 8,013 | 24 ms | 59 ms |
| 1,000 with no output, 8 folders deep | 31,013 | 50 ms | 107 ms |

A script with 5,000 reads gives 3 entries, and one with 20,000 gives 9. None of them is a gap.

## Risks / Trade-offs

- Each call of a tool in a turn asks the database for its time, also a call that reads nothing → no flag says which tool reads, and a wrong flag would lose the name of a file. The question takes 0.3 ms.
- `edit_file` reads the file that it changes, and the log has no read for it → its entry has the file after the edit, and a step has the same limit.
- `look_at_block`, `preview_report`, and `list_pinned_artifacts` give no read → they show the pinned files and the blocks of the report, and the entries of the report name these files (the next change). The spec names this exception.
- A table search gives a path and a description and opens no file → no read.
- The process stops after the entry of a script and before DBOS has its result → the second run can keep a second entry with other files, and the gap says that the call ran two times. Each of them is true.
- In a step, the parts of an entry are the ones of the record of the host, also when a tool read the whole file → the record says what the machine received, and the standing spec takes the parts from it only.
- The process stops after a download moved a file and before its entry, and the second run ends before its look at the places, for example because its transfer fails → no gap. `write_file` has the same limit. A gap for each second run that fails would name downloads that placed nothing.
- The process stops after a download moved a file and before its entry, and then the address gives other bytes → the second run finds a conflict, and no gap. Most conflicts are a file of a person, and a gap at each one would name downloads that placed nothing.
- A name is too long for the disk, or a folder at the place of a file is closed → the call has a gap, also when nothing came into the project. A gap too much loses nothing.
- A script reads one file two times, and the file changed between the two → the entry has the two versions, as two files.

No question is open for the user.

# Design

## Context

A step already keeps what it made (`archive/2026-12-30-record-what-a-step-made`). This change adds what it read outside its own folder. Three parties know something of such a read:

- The capture of the sandbox and the read tools know the path. The capture also names an open that failed and the listing of a folder. A read tool also knows the version, because the host gave it with the bytes.
- The host knows the version of a file. Some hosts also keep a record of what the step received, with the parts and a digest of the bytes.
- The tables know which outputs exist, which step made each one, and when that step ended.

## Goals / Non-Goals

**Goals:** each read outside the folder of the step is one entry with a name that is proven, or with a reason. Two paths of one file give one name for each version. The log says if the list is complete. No failure of a question costs the step its work.

**Non-Goals:** the reads of a chat, of a report, and of the synthesis. A record of the host for the CLI. A repair of the hook of the sandbox.

## Decisions

### One function asks the questions, and it makes no fact

`nameReads` gives three things: the input of a command by its raw path, each file one time, and the word of the reads. `stepFacts` stays the one place that makes facts. The questions run only for a host with a log. Each question has a limit of 30 s, and after it no further page of a query starts. The store of the facts has none: the step waits for it, because no fact can get lost.

1. If a machine of the step stays after its release. Then `readsOf` of the registry, when the host has it. The question for the machine comes first: a machine that is gone then read nothing after it.
2. `outputsIn` for each folder that can be the output folder of an analysis and that the view does not name. Then each path has its place, and no path gets another place later.
3. `versionsRead` for each path in the view that a command opened and that the record of the host does not hold.
4. At one time: the evidence of each file of an analysis, and for each file of an index root the source of its download and its row in the listing. The three tables get each place, thus none of them can be silent about a path that another one knows.

Then `decide` gives the name of each read. It has no question and no lookup. An answer of the host is for one path, because the host answers for a path. What the tables and the other readers know is for the place, because a file can have two paths. Thus a table of the index root can also speak for the path in the analysis, when somebody opened the two paths. When this table gave no answer, the two paths say `no-answer`.

What goes into `decide` has a closed form too, because a fact that gets lost on the way looks as a fact that nobody has. The shapes of a row, the kinds of an answer, and the writers of an output are closed types, and the test of all combinations takes its cases from them. One schema examines each answer of the host. The type of the call record makes each read tool give the size of the whole file.

*Alternative:* `outputsIn` and `versionsRead` at one time. It saves one round trip, and only for a step that read in a folder that the view does not name. Then the questions of the host and the ones of the tables have two keys, and an answer with no place can hide a file.

*Alternative:* one entry for each read as it occurs. It needs a question for each read inside the call, and it cannot join two paths of one file.

### The name of a read

The table is at `decide` in the code, and the first row that is true gives the name. The reasons for the rows that are not obvious:

- **`not-in-view`:** the word says that the view of the start of the step does not hold the path, and this is all that the harness can show. Each machine of a step gets the mounts of the view of its own start, and no record keeps that view. A read tool is not in the machine. It got the version from the host with the view of its own call, thus its read is known also outside the view of the start.
- **`no-answer` for a folder that nobody knows:** a file below `{folder}/runs/...` of an index root can be the output of an analysis. Its name is then the one of the output. Without the answer, the name of a project file would be a second name of one file for ever.
- **`absent`:** a program probes many paths that do not exist, for example an import of Python. Only a row of the tables, a read tool that got the bytes, the record of the host, or the version of the file at its other path shows that a file was there. The listing has one row for a data file and its index, at the path of the data file. The row does not name the index, thus each index that the data file can have counts as shown. The usual programs look for an index with `stat`, which the capture does not report. A read goes away only when each table that can show a file there gave its answer.
- **Two names of one file:** a read tool got the version with the bytes, thus its answer proves its own read. It proves nothing about a command that read the file at another time. When the host does not know the version of the command, the command has the file with a reason, and the read of the tool keeps its version. *Alternative:* give the command the version of the tool. It would sign a guess.
- **A file of the own step at its path in the index root:** the place decides, and not the text of the path. The step has no read of its own file. The command has it as an input with `no-version`, because the facts of the own files have their own looks, and this path has none.
- **A download:** a step downloads a file and then reads it. A host cannot always give a version that is newer than the start of the step. A download replaces no file, thus the version of now is the one that the step read when the row of the download has it.

### An output has its name only with evidence

A file below `runs/{run}/{step}/` has the name of the output only with these three facts:

1. An output of the ledger names the file. The maker gives the name of the output only to such a file, and each other file has the hash of its bytes there. A folder such as `node_modules` has no output, and neither has a file that a person put into the folder of a run.
2. The step that writes there ended before the reader started.
3. Each lease of its workflow was released before the reader started. The question comes at the end of the reader. Thus a lease that was open at the read can be released at the question, and its time shows it. A cancel ends the row of a step first and its machine later.

Else a program could still change the file, and the name with no version would be wrong. A file of a chat has the name of its row only when the row has the version of the read.

Each time comes from the clock of the database. `completed_at` came from the clock of the process: a process that is ahead makes a dependency look like a step that did not end, and then one output has two names.

### The record of the host wins for the parts and the digest

A whole read with a digest says more than a part, thus it wins. All parts of one file together give the union of their ranges and no digest, because no digest covers the union. Parts with different units (bytes and pages) have no union, thus the read has no ranges.

The kernel refuses a digest or a range of another form, and then the log has a gap in the place of the read. The record is a text of the host, thus one schema examines its form, where the record enters. A digest or a range that the kernel refuses costs only itself, and the read stays. A value of another type, another unit, or a path outside the index root shows a host that the harness does not understand. Then the whole record is no answer, because `complete` beside a dropped file is false. The version is an opaque text of three ports (the record, `versionsRead`, and the bytes of a read tool), thus `decide` examines it for all of them.

Two paths of one output can have two versions in the record, for example when a person moved the folder during the step. The two reads have one name, and the read has the first version and no parts. The versions to compare are the ones of the record, because a read with no name has none. The input of a command has neither, because the record is of the step and not of the command.

### The word of the reads

The first word that is true: the word of a refused record, `no-answer`, `end-missing` (the record of the host has no end, or a machine of the step stays), `disabled`, `truncated`, `no-frame`, `no-host-record`, `complete`. The end of a release does not show that the machine is gone, because the release only logs a machine that does not go. Thus the harness asks the leases (`hasLiveSandbox`). A signed `complete` is permanent, thus only a complete record of the host gives it. The kernel takes as a word only `[a-z_-]` with a letter at each end and at most 64 characters, thus each other word of a host becomes `refused`.

### One transaction for the facts of a unit of work

`record` kept its pages one by one. A crash between two pages left a part of a list, and a second execution could add facts that do not agree with it. Now all pages are in one transaction, and `step_reads` is its last row. Thus the row proves that the facts of the step are there.

`recordOnce` also decides which execution counts. Its insert of the last row waits for each open transaction with this name, and it adds the row or it finds it. When it finds it, the transaction rolls back. *Alternative:* look for the row before the questions. Two executions at one time then both find nothing, and the log gets the names of the two. A look costs one query for each step, and it saves work only after a crash. Thus there is no look, and a second execution asks its questions again.

The server ends a session that is silent for 60 s in this transaction, because a host that is lost there would keep the names of its facts locked. A wait for a name ends after 10 s, with a warning and a new try. Measured on a local Postgres with `fsync = off`:

| | Before | Now |
| --- | --- | --- |
| One fact, median | 0.28 ms | 0.77 ms |
| 20,000 facts | 0.82 s | 0.88 s |
| The longest wait of another writer of `step_reads` of the same step | 25 ms | 28 ms |

One fact sends 5 messages, and it sent 1 before. Thus a round trip of 1 ms adds 4 ms to these numbers. The one caller of `record` is the start of a run.

### The secrets of `curl` come from its manual

The list of the options with a credential comes from https://curl.se/docs/manpage.html, and the test has each of them. A list from examples had a gap in each review. `-E` (`--cert`) and `-b` (`--cookie`) stay out, because `grep -E 'chr1:100'` and `samtools view -b x.bam` have the same letters, and a wrong match costs the rest of the text for ever. `-U` ends its user at a quote, because `bowtie2 -U "$reads" --rg SM:s1` is a usual line.

## The responsibility map

The rows of the archived designs of `provenance-recorder` stay. These rows are new, or they replace the row with the same name.

| # | Rule | Place | Test |
| --- | --- | --- | --- |
| G1 | One file has one name for each version that the step read, by each path and by each reader. The place of a path is made one time, before the first decision, and it is the only key of what is known of a file. A read tool proves its own read only, and it gives the size of the whole file | `placesIn` and `decide` in `step-reads.ts`, `placesOf`, `readFile` | Each combination of a kind of a place, an answer, a second reader, and a set of failed questions, with the kinds from the types. The first lines, the last lines, and the whole file of `read_file`. An output by its two paths and by a read tool. An analysis outside the list of the view, one that the list has with no output, one that moved, and the own one. The own step at its path in the index root. A record of the harness below an output folder |
| G2 | A file has the name of an output only when an output of the ledger names it, and its step ended and released each lease before the reader started. A file of a chat has it only at the version of its row | `queryReadEvidence`, `decide`, `fileOf` | Each combination, as in G1. A step that can still write, a canceled step whose lease ends between the read and the question, each status with an output, a file with none, a retry, the synthesis, a dataset, a file of a chat with another version |
| G3 | A process with another clock does not change which step ended first | `updateStepExecution` | A process clock that is one hour ahead |
| G4 | A read with no proof of its version has a true reason, and it is in the log | `decide` | Each combination, as in G1. Each reason |
| G5 | A read goes away only with a proof that no file was there: the host says `absent`, each table that can show a file there gave its answer, and no table and no other reader shows one, at each path of the file. No answer is no proof | `hasFile` of `evidenceAbout`, `decide`, `IS_FILE_SHAPE`, `queryListedFilePaths` | Each combination, as in G1. Each shape of a listed row, and an index file. A probe, the folder of a dataset, a lost output, a lost listed file, a lost download, a file that a read tool got at another path. Each table with no answer |
| G6 | The name of a file keeps each character, also a blank at its end | `pathOf` in `step-reads.ts` | A file, a download, and a listed file whose name ends with a blank |
| G7 | A read has the parts and the digest that the host recorded, and never a digest of other parts or the parts of another version. The version of a part is the one of the record, also when the read has no name | `joined` and `nameReads` in `step-reads.ts` | A part and the whole in the two orders, two parts that overlap, a part inside another one, bytes and pages in each order of three parts, two versions of one output with its name and with none |
| G11 | The record and the versions of the host have one schema each. An answer of another form is `no-answer`, and it costs no other fact of the step. The log line names at most the first 10 wrong fields, with no text of the host. A digest, a range, a word, or a version that the kernel refuses costs only itself, and never the read | `ReadsRecordSchema`, `VersionsReadSchema`, `inForm`, `ReasonSchema`, and `decide` in `step-reads.ts` | Each wrong type, unit, and path. Each other form of a digest, of a range, of a word, and of a version. Each wrong form of a version, and a wrong count. The log line of 1,000 wrong answers. The kernel takes each read of such a record |
| G8 | `complete` stands only for a complete record of the host. Each other word is the first true reason | `wordOf` in `nameReads` | Each word, the order of two words. A machine that stays after its release, with the real leases. No answer about the machine |
| G9 | No question fails the step or keeps it for more than its limit, and no further page of a question starts after it | `answerOf` in `nameReads`, `eachPage`, `outputsIn` | An abort between two pages of each table and of the folders. A port that throws, one that never answers, one that refuses, a table with no answer, an answer with a wrong count |
| G10 | A program in the sandbox cannot make the harness ask the host without a limit, and a path with many folders costs only the time to read it. At most 1,000 folders go to the host, which is 20 requests. The work for a path grows with its length, and not with the count of the analyses | `FOLDER_LIMIT` in `nameReads`, `possibleOutputFolders`, `placesOf` | 1,000 folders and 1,001. 200 paths of 64 KB with up to 32,000 folders. 400 paths of 42 KB that share 999 folders. 100,000 paths in a project with 4,000 analyses |
| G12 | Each tool of a sandbox agent that gives the content of a file gives its read, with the version of the host and the size of the file | The `lineage` of the read tools in `agents/sandbox/shared.ts` | A list of each tool of a sandbox agent: a tool that is in no list fails the test. The tools that the step adds for its report, its summary, and its messages read no file. Each read tool gives its version. `read_file_regions` with a table, with an image, with a workbook that it cannot read, and with no region |
| F10 | The facts of a step are in the store all or none. `step_reads` is the last one, and an execution keeps nothing when it is there already | `recordOnce` in `recorder.ts`, `keepStepFacts` | A stop between two pages, a database that comes back between two pages, a crash of the engine after the facts with files that changed, two executions at one time, an open transaction with `cut` that commits or rolls back |
| F13 | A defect of the facts stops no step, and the log says `no-facts` | `keepStepFacts` | A result with no correct hash |
| F14 | With no log, no question goes to the host and no fact is kept | `keepStepFacts` | The durable operations of a step with a log and with none |
| F18 | No text of an entry has a secret of a listed form. The options with a credential are the ones of the manual of `curl` | `entry-text.ts` | Each option in each spelling, usual commands with the same letters, two secrets in one line, 200,000 characters of each part of a pattern |
| F20 | The looks of one command cost a bounded time and a bounded memory. A path with more than 100 names below the folder of the step gets no look, and neither does a path behind 16 Mi characters | `withFolders` in `workspace/file-looks.ts` | A path with 32,000 folders. 4,000 paths with 100 names each. 20,000 usual files each get a look |

**Access:**

| Caller | Action | Owner of the data | Answer |
| --- | --- | --- | --- |
| The step, with the session of its run | `readsOf`, `versionsRead` | The host | The host decides with the credential of the session. A refusal gives `no-answer` |
| The step | `outputsIn` | The host | The view names only analyses of the project of the session, and only the host can prove it. The harness takes only the analyses whose folder it asked for |
| The step | The evidence, the downloads, the listed files | The harness | Only for paths that the capture, a tool, or the host named. An entry holds a path, a version, and a hash, and no content |

No person has a name in these facts.

**Copies.** The version in the call record of a read tool is a copy of the answer of the host at the read. Its key is the call, and nothing changes it. The view is the one of the start of the step, because the machine has the mounts of that view.

**Concurrency:**

| Two at one time | Result |
| --- | --- |
| The facts of a step, and the end of its run that says `cut` | The two write the same `step_reads`. The second one waits for the first one. When `cut` commits, the step keeps nothing. When the facts of the step commit, their word stays. No wait can turn into a circle, because the end of the run has no other name of the step. A wait ends after 10 s, and the step tries its whole list again |
| Two executions of one step | The second one waits for a name of the first one. When the first one commits, the second one finds the word and keeps nothing. When two lists have other orders, each one can wait for the other: the server ends one of them, and it tries again |
| A step reads a file that a person changes | The host answers for the start of the step, or it says `unknown`, and then the reason is `version-changed` |
| A download of the same step | The row of the download has the version |

## Risks / Trade-offs

- [A step with outputs whose machine stays after a failed teardown, or whose late release has no row any more, because the sweep deletes it after 5 minutes] → four rare facts at the same time: the release came after the start of the reader, the reader ran for more than 5 minutes after it, the step was canceled or failed after its registration, and a background program wrote. A rule "no row of a lease is no proof" would give a second name to each output of a failed step that a later step reads. Here a background program can write a result again, and a reader gets it with the name of the output. When the file has an output of its own and its size changed, `fileOf` gives it the version of the host. Else the entry has the version of the read beside the name. A step that waits for the end of its machine would close it, but each host would then wait longer for a step.
- [An absent member of a folder dataset] → no read, although the dataset has a row. A reader of Zarr probes names that never existed, and the row has no list of its members. A read for each probe would be false.
- [A person adds a file to a Zarr store of a step that ended] → each path below the store is a member, thus the file has the name of the output for each content, beside the version of the read. This is the same limit as a file of the same size in the place of an output.
- [The view has no own output folder, the host does not answer about the folder, and a command reads a file of its own step at its path in the index root] → the step has a read of it with the reason `no-answer`.
- [A person deletes a file while a step runs, and a download puts another one at its path] → a read before it can get the version of the download. The step itself cannot delete the file, because its machine has each index root read-only.
- [An absent index of an index, for example `a.fa.fai.gzi`] → no read. The listing gives it to the data file, and the query looks one step up. No usual program writes such a file, and a search with no bound would make about 2,000 places from one forged path.
- [A name of an index that never existed, beside a data file with an index] → when a program opens it, the log has a read with the reason `absent`.
- [Two readers read a file of a canceled step, and its output row commits between their questions] → the first one has the version of the host, and the second one the name of the output. The two names are true, and no name has two contents.
- [A machine that a step gets later has a source that the view of the start does not have] → a read of a command there has the reason `not-in-view`, which is true for the start of the step. The log has the path and no version.
- [A step reads a record of the harness below the output folder of an analysis that the view does not name] → the read is a file of the project with its version. No question asks for the folder of such a path.
- [A read tool opens a table and refuses it, for example with no such column] → no read, as before this change. The agent gets no row, but it can get the names of the columns.
- [More than 64 pages of facts in one transaction] → each page has a savepoint, and more than 64 of them slow each other reader of the table, for about 1 s. A page ends at 500 facts or at 8 MiB, thus about 32,000 usual facts have so many pages, and fewer facts with a long text.
- [The paths of one command that go to `versionsRead` have no limit] → a host gets each path that the capture reports in the view. The port takes the whole list in one call, as before this change, and the capture ends at its own limit.
- [A host with a log keeps outputs in an index root and ignores `outputFolders`] → a file of an analysis outside its list has the name of a project file. The type says that such a host must answer.
- [A step reads outputs of more than 1,000 analyses that the view does not name, each one at its path in the index root] → each of these reads has the reason `no-answer`, and so has the word of the reads.
- [A program opens an absolute path that has `..` behind a link] → the path names another file than the one that the program opened. The hook gives the real path only for a relative one.
- [A host that says `absent` for a file that was there and that no table knows] → the read is lost. The diagnostics have the count of such paths.
- [A host calls its record complete, and it is not] → the log signs `complete`. Only the host can know it.
- [A read tool of an earlier version of the harness] → its record has no version, thus the read has the reason `no-version`.
- [A step that read more than 100,000 files] → each file is an entry, as each result is. The pages bound the memory of the text.
- [One page of forged paths with 499 folders each costs the evidence query 0.6 s, and usual paths cost 10 to 16 ms, with 500,000 outputs] → the limit of 30 s ends the pages after it.
- [The end of a step has the clock of the database, and the end of a run the one of the process] → with a process whose clock is wrong, the log can say that a step ended after its run. No name depends on the end of a run.
- [The path of an output breaks the rule of the table, for example with a `\`] → the table has no row of it, thus its reads have the version of the host.
- [The database does not answer for more than 60 s inside the transaction] → the server ends the session, and the recorder tries the whole list again.
- [The store refuses a fact in each form, also as a gap] → only this fact is lost, with one error in the diagnostics, and the word of the reads does not say it. A list with no such fact would lose all others for one defect. When the store refuses the word, no fact of the step stands.

## Migration Plan

None. No host gives a log.

## Open Questions

None. Four decisions: a file that a person put into the folder of a run has the version of the host and no maker, an own file that a read tool read is no fact, `no-facts` is a word of `step_reads`, and a record of the harness has the reason `not-in-view`.

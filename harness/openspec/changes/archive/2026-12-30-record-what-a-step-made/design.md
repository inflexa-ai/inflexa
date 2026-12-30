# Design

## Context

- `registerResults` hashes the results of a step and registers them, inside the durable step `register-artifacts`. The hashes are only in the memory of that step: a replay does not hash again.
- The collector of a step gets the call record of each tool call. DBOS keeps the record in the result of the call, and `foldCallRecords` gives the records again on a replay, in the order of the calls.
- The records of the collector have one writer for each path, the last one. The registry of the host needs that form. A log needs each version.
- The capture of the sandbox gives the paths that a command read, wrote, and removed. It gives no hash and no order inside one command. Its hooks (`preload`, `python`, `r`) run inside the processes of the command, thus they name the command. Its third layer, inotify, watches folders: it reports what any process does there, and also its own walk over the folders and the open of a file for a write.
- **The capture misses changes.** It sees no file that moves with its folder, no file that moves into a folder of the same command, no change between two commands, no folder above its limit of 1,000, and no name of a link whose target changes. It says nothing about any of them. Thus "the capture reported no change" is no proof.
- `diskVersionOf` in `workspace/confined-open.ts` gives the version of a file on a disk: its inode, its size, and its two change times. No program can set the status time.
- `fileOf` in `provenance/file-name.ts` gives the name of a file from its place and from what the harness knows of its bytes.

## Goals / Non-Goals

**Goals:**

- Each version that a file tool wrote, each command, and each result of a step that completed is in the log, one time, after each crash.
- No fact says a wrong thing. When nobody knows, the fact says that.

**Non-Goals:**

- The reads of a file outside the folder of the step, the read tools of the agent, the question for the versions, and `step_reads`. They come in the next change.
- The files of a step whose registration did not succeed, for example a step that failed or was blocked. The log has only its end. A cancel that comes during the registration removes no fact.
- The cutover of a host, and the removal of the events of today.

## Decisions

### The harness looks at the files after each act

After each command, the harness takes the version of each own file that the frame names. The mutator takes it after each landing, and the step takes it once more after the hashes of the results. The call record holds the versions, thus a replay looks at nothing again. `createFileLooks` (`workspace/file-looks.ts`) is an open and an `fstat` below the root of the analysis. It gives a version, `folder`, or `gone`. It gives nothing for a link, for a file behind a link, and for a path whose disk did not answer or gave an error. A look that fails never fails the call, because the write or the command before it is done.

**Two equal versions prove that nobody changed the file between the two looks. Each other pair proves nothing.** A path is a file only while its folders stay: see the last row of the read table. This one comparison replaces each rule that took the silence of the capture as a proof. A moved folder, a program in the background, a link, a folder above the limit, and a call with no record each give a version that differs, and the fact then says that nobody knows.

**A network disk must not give two equal versions for a changed file.** At an open, an NFS client asks the server for the attributes of the file, also when its cached ones are fresh, and it writes its changes back at a close (nfs(5), close-to-open). Two holes stay, and the harness closes the two:

- The client keeps the *name* of a file until the attributes of its folder expire, 30 s by default. Thus after the move of a folder, a direct open can lead to the old file with its old version. The open of a folder asks the server for the folder too (`nfs_lookup_verify_inode` in `fs/nfs/dir.c`). Thus the look opens each folder from the folder of the step down, before the files below it.
- A program that still has a file open can hold bytes that the server does not know. Thus a version is *doubtful* from the command on that opened its file for a write and left the version equal. Nobody knows the bytes that a later command read there.

A disk with `nocto` gives neither of the two, thus it is not permitted for a host with a log. `ProvenanceLogOpts` says so.

**The cost.** Only a host with a log pays it. On Node, with its default of 4 threads for file calls:

| Files that the frame names | Local disk | 1 ms more for each open |
| --- | --- | --- |
| 100 | 10 ms | 56 ms |
| 2,000 | 40 ms | 0.8 s |
| 20,000 | 0.4 s | 7.6 s |

At most 32 looks run at one time, and a look ends after 10 s with what it has. Each path with no answer is unknown, and its reason is `no-answer`. The call record grows by about 100 bytes for each path.

*Alternatives.* (1) More rules for the holes of the capture: each rule closes one hole, and an unknown hole still signs a wrong fact. (2) A flag in the frame for the limit of the watch: it needs a new sandbox image, and it closes one hole. (3) A hash of each file after each command: it reads each byte again.

### The collector keeps the acts, and it decides nothing

`recordAct` appends. The two places that feed the collector today add their act: `recordFileToolWrite` and `feedExecFrame`. The loop runs the calls that change something one at a time, thus the order of the acts is the order of the calls.

`files` of a command is `null` when nobody knows its files: the capture did not start, its list passed the limit, the machine died, or the call ended with an error after its start. A command with an empty list is a different thing: it touched no file.

A call that ends with an error after it changed files gives its record too, on the failure (`withCallRecordOnFailure`): a template whose script landed, and a command that started (`hasCommandStarted`). Else the log has no entry for a version that a later command ran. A command that no machine took is no act: its result has `hasStarted: false`, for a machine with no exec token and for a dead machine that refused the submit.

The form of the records of today does not change. They go away with the registry form at the cutover of each host, and the acts stay.

### One pure function makes the facts

`stepFacts` gets the acts and the results, each with its versions. No other code decides what a step made.

**Each claim needs a proof, and with no proof the fact says that nobody knows.** The claims are three: a command made these bytes, a command read these bytes, and a reported read was no read.

**The writer of a result**, the first rule that is true:

| Case | Writer |
| --- | --- |
| A tool wrote these bytes at this path | The first call that wrote them. Its own fact has the name of the output, and no second fact has this name |
| The first look that found the last version is the one after a command, a hook of that command reported a write of the path, no tool wrote these bytes there, and the file is known as new (below) | The command |
| Each other case | Nobody knows: `by: "step"` |

The file is known as new when one of these is true. Each other file can have been there before, for example a database that came with its folder, and then a hook reports a `SELECT` as its write:

- A look before the command found another version, or no file, and no command reported a write of a folder above the path after that look. The watch must also report the path in this command. In a folder with no watch, the silence about a moved folder is no proof.
- There is no such look, and inotify saw the file appear.
- There is no such look, and the capture reports a write of a folder above the path by the same command. inotify can miss the first files of a new folder.

**A look at a path proves something only until a command reports a folder above the path as written.** That command can put another folder there, and no frame names the files that come with it. One function of `stepFacts` decides this, for a read and for a writer.

A write that only inotify reports names no command, because inotify watches the folder and not the process. Thus the result of `mv` and of `sed -i` has no known writer. This is the price for a program in the background, whose files look the same.

**The files of its own step that a command read.** A reported read is no read only for a row of this table, and the table is closed:

| Case | What shows it |
| --- | --- |
| The path is a folder | The look after the command says so, or the path is gone and the look before said so. The look before did not find a file |
| The command made the file, and the file is not its script | No look before found a file, inotify saw the file appear, and a hook reports the write too |

Each other reported read stays:

| Case | The read |
| --- | --- |
| The look before the command and the look after it found the same version, its bytes are known, it is not doubtful, and no command reported a write of a folder above the file after a look found that version first | These bytes |
| Each other case | Unknown, with the first reason that is true: `open-of-write`, `no-answer` when a look gave no answer, `replaced` when a look found another version before or after it, else `no-version` |

**`open-of-write`: a hook reports that the command wrote the file, and neither `preload` nor `python` reports a read of it.** inotify reports the open of a write too, and R opens a file through `file()` for the two. Thus nobody can tell if the command read the file before it wrote it. A command that writes an existing file again gets one such input. A reader of the log can hide it, and the log does not lose the read of a program that no hook sees.

The bytes of a version are known when a tool wrote that version, or when it is the last version of a result. Equal bytes at the two looks are not sufficient: another process can write other bytes between them, and the command reads those and writes the first ones back. The version of an unknown read holds the key of its call, because the step writes the file again between two commands.

A command can move a folder away, read a file of another folder at the same path, and move the first folder back. The file then has its version again, but the command read other bytes. The capture reports the folder as written, thus each version that was found before this proves nothing for the files below it. A program in the background can still move the folders after the report, thus this stays until a write gives the file a new version.

**The hook of the sandbox says too little for an open that reads and writes.** `provtrack.c` reports such an open as a write only, and SQLite opens each database that way, also for a `SELECT`. inotify reports the open, thus the read stays as `open-of-write`. A folder with no watch has only the hook, and then the read is lost. The hook must report the two before a host gets a log. The harness then needs no change, because a read of `preload` always stays.

**The script of a command.** `scriptPath` is a word of the command line that looks like a script, thus a guess. The kernel makes a read of it. Thus a command has it only when a hook reports that the command read that path. `echo 1 > a.py` runs no script, and `curl https://ana:pw@h.org/x.sh` reads no file.

A command can write its script, run it, and write it again. When the script is an output and no input, the kernel says that the command read the output, thus the last bytes. Nobody saw the bytes at the run. Thus the script that a command wrote itself stays a read, with an unknown version.

### Each free text of an entry has no secret of a listed form

An entry is permanent. A person or a model can write a password into a text, thus each free text of an entry goes through `provenance/entry-text.ts`: the words of a command, the settings and the reasons of a template, the plan summary of a run, and the title of a report. A path, an id, and a name of a catalog are no free text. The URL of a download loses its credentials before the harness stores it (`shownUrl`). The environment of a command is in no fact.

**The spec has the closed list of the forms.** No rule can find a secret of each form. A form that is not in the list is an addition to the list, and no defect of this design. A name or an email stays too, as the table of the events says.

- **From the start of the first secret on, the rest of the text goes.** No rule looks for the end of a secret. The end depends on the language of the text: a shell, R, Python, JSON, YAML, and each one inside another one. A wrong end leaves a part of a password in a permanent entry, or it takes the start of the next secret with it, and then the rest of that one stays.
- Each rule looks at the original text, and the first start wins. Thus the rules have no order, and no rule sees the marker of another one.
- Each word of an argument vector is a text of its own. Thus the other words stay, and so does their count, and two commands stay two records.
- **The price.** A line with a secret loses each word behind the secret. `PGPASSWORD=x psql -c "select 1"` in one line of a shell becomes `PGPASSWORD=[REDACTED: a secret and the text behind it]`, and the log does not show `psql`. A name such as `sep_token = "[SEP]"` starts the cut too. A script in a file loses nothing, because the log has only its hash.

*Alternative.* The rules of the shown tool calls (`redactSecretForms`): they end a value at a comma, a semicolon, or a quote. A person must see the rest of a shown text, and a shown text is not permanent. With rules that find the end of each value, 21,510 of 414,920 lines with two secrets kept a part of one. With no end, the count is 0. The two use the same secret words, key formats, private keys, and URLs.

### The item of a file decides whether it is an output

The results are the files that the registration wrote as items of the step. A reader finds the output by its item (`fileOf`), thus the maker uses the same rule, and the two give one name. A file that the host could not store keeps its item, and it stays an output: `files_not_stored` of the step says that its bytes are gone. A version of a tool that has no item has its hash in its name. A command names only the outputs whose bytes are known, thus a file that a later act replaced or removed has no entry from its command.

### The facts are kept inside `register-artifacts`

Only this step has the hashes. After the registration is `ok`, it makes the facts and waits for `record`. An `err` says that the harness stops: the step throws, DBOS is closed already, and the workflow stays `PENDING`. The next process does the step again with the same names, and the first content of each fact stays.

A new durable operation is not necessary, thus a step from before this change goes on with no `DBOS.patch`.

A defect in `stepFacts` must not cost a person the results of the step. It is one error in the diagnostics, the step goes on, and the log has only its end.

### The recorder makes one page of text at a time

`record` made the text of all facts before the first insert. A step can have a fact for each of many thousand files. Now each page makes its own text: at most 500 facts or 8 MiB. One fact above 8 MiB goes alone in its page. For 80,000 results, the peak of the memory goes from 600 MiB to 130 MiB, and 20,000 results take 1.3 s to 2.8 s.

## The responsibility map

The rows of the archived designs of `provenance-recorder` stay.

| # | Rule | Place | Test |
| --- | --- | --- | --- |
| F1 | A result with its hash is one file with the name of the output, and its writer is the one of the table above | `stepFacts` | An edited script, a template that runs its script, `summary.md`. Real frames: the move of a folder, a database that came with its folder, also after a look at its path, a program in the background, a link, a write through a link, 1,001 folders |
| F1a | No list has two facts with one name | `stepFacts` | A tool writes A, then B, and a command restores A. The model of F4a |
| F2 | An earlier version of a tool has its hash in its name. A file with no item never has the name of the output, and each file with an item has it | `stepFacts` | A, B, C, then a removal. A file in `node_modules`. A file that the registry did not store |
| F3 | Each command that a machine took is one entry with the id of its call, also when the call ended with an error. A command that no machine took is none | The call record of `execute_command` and `run_template`, `hasStarted` in `sandbox/exec.ts` | Two commands with no file. Each cause of an absent list. A command past its deadline. A template that is refused after its script landed. A machine with no exec token, and a dead one |
| F4 | The read of an own file is the one of the tables above. A read that the capture reported disappears only for a row of the closed table | `stepFacts` | A version that nobody saw. Real frames: `mkdir`, a second run of a script, a file moved into a new folder, a removed folder, an append, Python, R, SQLite, a file that becomes a folder, a program that no hook sees before a move and before a write |
| F4b | A command has a script only when a hook reports the read of it. A script that is an output of its command is also an input, with an unknown version | `stepFacts` | Real frames: a command that only writes a script, one that writes a script and runs it, and one that then writes it again. The test reads the document that the kernel makes |
| F4c | A look at a path proves something only until a command reports a folder above the path as written, for a read and for a writer. With no watch of the folder, no look before proves who wrote the file | `isStale` and `watched` in `stepFacts` | Each history of two folders with one file each, with a watch and with none: a write, three free acts, and then a read or an open. The real frames `rmMvSelect` and `manySwap` |
| F4a | No history of a file gives a wrong fact, and none loses a read, whatever the capture leaves out. Each exception has a name in the risks and in the test | `stepFacts` | Each history of one path with at most four acts, against a model of the disk, with each subset of the layers and with programs that no hook sees. A change that no frame reports can come between each two acts. Real frames of two folders that change places, also after the report of the capture |
| F5a | A version is taken after its act and before the next one, and it is in the call record. A look that gave no answer, or that failed, proves nothing, and it fails no call | `execute_command`, `run_template`, the mutator, `createFileLooks` | A crash between a command and its record. A replay after a later change of the file. An open that never answers, an open that the disk refuses, and a close that fails |
| F5b | The look follows no link, and it looks at nothing outside the folder of the step. On win32 it follows a link that stays below the root | `createFileLooks`, `openBelow` | A link to a file outside, a folder that is a link, an absolute path |
| F5c | On a network disk, two equal versions still prove that nobody changed the file | The order of the opens in `createFileLooks`, the doubtful versions in `stepFacts` | A folder opens before the files below it. The real frame `append`: an open for a write that changes nothing |
| F12 | Only a step whose registration succeeded keeps these facts | `register` in `workflows/sandbox-step.ts` | A registration that the host refuses |
| F13 | A defect of the facts stops no step | `keepStepFacts` | A result with no correct hash |
| F14 | With no log, no fact is kept, nobody looks at a file, and the durable operations are the same | `keepStepFacts`, the wiring of the step | The durable operations and the call records of a step with a log and with none |
| F15 | The facts go to the table in pages, and each page makes its own text | `pagesOf` in `provenance/recorder.ts` | A list above one page, and one fact above the limit of a page. A measurement with 20,000 files |
| F16 | A crash gives the same facts: in the middle of the step, between a command and its record, and between the registration and its record | The call records, and the names of the facts | The three, with the real engine |
| F17 | A stop of the harness before the facts are kept leaves the step open | `keepStepFacts` | An `err` of the recorder. A real process that stops while the database refuses the facts, and a second one |
| F18 | From the start of the first secret of a listed form on, the rest of a free text of an entry goes. The other words of a command stay | `entry-text.ts`, called by `entryOf` for each such text | Each form of the list, with each character that ends a word of another grammar, in a line, in a word, and in a line of a shell inside another one, with each usual way to put a quote into a quoted line. Each spelling of the option of a user. Each two forms in one line. A secret behind each long text. Each field of an entry that holds a free text. Texts with no secret |
| F19 | A path with a NUL costs only itself. Its entry goes where the answer of the sandbox comes in, because the call record takes the NUL out of a text, and then the path is the one of another file | `ProvenanceFrameSchema` in `sandbox/types.ts` | An answer of the sandbox with such a path in each list |
| F20 | A path of the capture costs a bounded time. A path with more than 100 names below the folder of the step gets no look, thus nobody knows its bytes and its writer | `withFolders` in `workspace/file-looks.ts` | A path with 32,000 folders, and one on each side of the limit |

**Access.** The program acts. No person has a name in these facts. The analysis comes from the input of the step. A text and a path can hold what a person or a model wrote, as the document of today does. F18 takes the secrets of a listed form out of the texts.

**Copies.** A version is a copy of a state of the disk. Its key is the path and the act, the call record holds it, and nothing changes it. It is never "fresh": it says what was there at the look. The acts are in the memory of one execution of the step, and a replay makes them again from the call records.

**Concurrency:**

| Two at one time | Result |
| --- | --- |
| `record` and the end of the run | The two lists have no common fact in this change |
| A cancel, and a step in `register-artifacts` | The facts can come after the end of the run. They are correct, because the step made these files |
| A program of an earlier command writes a file between two looks | The version differs, and no hook of the later command reports the write: nobody knows the writer |
| A program of an earlier command changes a file that this command opens for a write, before the look after this command | The file has this command as its writer, and this can be wrong. See the first risk |
| `record` waits, and the harness stops | `err`, thus the workflow stays `PENDING` |

## Risks / Trade-offs

- [A command opens a file for a write, and a program that an earlier command left in the background changes that file before the look] → the result names the command and not the program. Two processes write one path within the time of one command, and nothing outside the sandbox can tell them apart. Each other case of a program in the background gives an unknown writer.
- [A program in the background writes a path between the landing of a tool and its look, some milliseconds later] → the version of that program reads as the one of the tool, thus a later read of it can name the bytes of the tool.
- [Two changes of one file with the same size within one tick of the clock of the file system] → one version for two contents, when a look comes between them.
- [A command opens a file for a write and changes nothing, and the look before found an earlier version of the file] → the command is its writer. This occurs after a command with no list of its files, or after a program in the background.
- [One command moves a folder with a file into place, and then opens that file for a write and changes nothing] → the command is its writer, unless a look before found that version.
- [One command moves two folders away and back, and writes between] → the command can be named as the writer of a file that the other folder brought.
- [A folder with no watch: a folder above the limit of 1,000, or a folder that the same command made or moved into place] → only the hooks see such a folder. The read of a program that no hook sees is lost, and so is the read of an open for a read and a write (SQLite, HDF5 in the mode `r+`). When two folders change places there during a command and change back, a read can name the bytes of the first folder.
- [A folder with no watch, and a file in it that two commands write] → the result has no known writer. The first write of a file there has none too, unless the same command made the folder.
- [A folder that had no watch in an earlier command and has one now: a command moved another folder there, and the next command opens a file in it for a write and changes nothing] → that command is the writer. The capture does not say which folders it watches.
- [A folder that a look found at a path, a command that puts a file there with no report of the path, and a command that reads that file and removes it] → that read is lost.
- [A command writes a script and runs it with quotes around its path, for example `python3 "a.py"`] → the harness does not see that the word is a script. The command has no script and no read of it, and no fact is wrong.
- [A program in the sandbox sends a report to the tracker itself] → the log says what the report says, for example that a command wrote a file. The tracker does not examine the sender. Such a program can also write the file.
- [A folder that moved away and came back] → each file below it is unknown to the later commands, until somebody writes the file again.
- [On a network disk, a program in the background holds a file open over two commands and no hook sees its open, or it writes through a memory map] → a later read can name the bytes at the server.
- [A command reads a file that nobody looked at, and it also makes that file: it removes it and makes it again, also as a folder, or it moves it into place, reads it, and appends to it] → that read is lost, because it looks the same as a file that the command made and read back.
- [A command removes a folder with folders in it that nobody looked at] → a read of each inner folder, with an unknown version. A look at each folder below a removed one is not possible after the removal.
- [On win32, a look follows a link that stays below the root] → the version is the one of the target, thus two equal versions still prove that the bytes of the target stayed. When the link names another file for a time during a command, a read can name the wrong bytes.
- [An `edit_file` whose process stopped after the landing] → its record has no version, because the harness stored it before the landing. A later read of that version is `no-answer`.
- [The network loses the answer to the submit of a command that the machine took, or the harness and the machine stop together in the middle of a command] → no entry of the command, because the second execution finds a dead machine and cannot know that the command started. Its files have versions that nobody expects, thus no fact about them is wrong. The diagnostics name the lost machine.
- [A crash between the command of a template and its record] → the second execution writes the script and its companions again, over a companion that the command changed. It was so before this change. The looks come after these writes, thus the facts agree with the disk.
- [`mv` and `sed -i`] → the result has no known writer. The entry of the command still has its arguments.
- [A command wrote a file, and a later act replaced it before anybody saw its bytes] → the command has no output for that version. The next read of it says `replaced`.
- [A command writes a script and runs it] → the read of the script has an unknown version, also when the bytes stayed. The next command that runs it knows them.
- [`chmod +x s.sh && ./s.sh`] → that run has an unknown version of the script, because the status time changed. The next run knows it only when the bytes stay until the end of the step.
- [A file appears with no trace, or the command moves it into place itself, and the command reads it] → that first read is unknown. The next command has a look before it.
- [A capture reports the open of a file that failed, a program in the background reads a file, or a command makes a folder, uses it, and removes it] → a read that did not occur. A read too many is better than a lost one.
- [A disk whose inode numbers change between two processes of the harness] → unknown writers and reads, and no wrong one.
- [One command with many thousand files] → its entry names each of them, thus a command that read 20,000 files is one fact of 12.7 MiB. The list of the files is in the result of the command already, and the log divides a large fact into parts.
- [A crash between two pages of one step, and a last look that answers in only one of the two executions] → a file can have the name of its command in one page, and the command can have no output in the other one. It needs more than 500 facts, or more than 8 MiB of them. The next change keeps all facts of a step in one transaction.
- [The release of the machine of a step fails] → a program in the background can change a result between two executions of the registration, until the sweep removes the machine. The next change closes this with the same transaction.
- [A line has a secret, or a name that ends with a secret word and has no secret behind it] → the log has nothing of the line behind that place, for example not the program in `PGPASSWORD=x psql`. The time, the exit code, and the files of the command stay.
- [A `-u` option has a quote behind it, and later in the line comes a colon that is not the one of a web address, or the next word has a colon, also on the next line] → the text ends at that colon, also with no secret, for example `python3 -u "a.py" --ratio 1:2`. A line inside another line has quotes of each form, thus no rule knows where a user ends.
- [The user of a `-u` option has more than 500 characters, or it is `http`, `https`, or `ftp` and the password starts with `//`] → the password stays. Without the limit, the time for a text of many such options grows with the square of its length.
- [A `-u` option directly behind the two characters `\n`, `\r`, or `\t` in a string, for example `printf "x\n-u ana:pw"`] → the harness sees a longer word and no option, thus the password stays.
- [A program in the sandbox reports very many paths in one command] → the count of the looks has no limit. A report of 20,000 paths with 100 names each gives 1.9 million looks, a call record of 526 MB, and a block of the process of 2.9 s. The next change limits the looks of one command.
- [A secret in a form that is not in the list, for example `mysql -phunter2`, `MYSQL_PWD=x`, a token as the user of a URL, a YAML value on the next line, or a password in prose] → it stays in the entry.

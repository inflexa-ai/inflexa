# Tasks

## 1. The acts

- [x] 1.1 Keep each write of a file tool and each command in the collector, in their order, with the id of the call (F16). Verify with the replay of a step on the real engine
- [x] 1.2 Give `foldCallRecord` the id of the call. Verify with the typecheck

## 2. The facts

- [x] 2.1 Write `stepFacts` in `src/execution/step-facts.ts` (F1 to F4). Verify each scenario of the spec
- [x] 2.2 Verify each history of one path with at most four acts against a model of the disk (F4a)
- [x] 2.3 Delete `ItemOfFile.path` in `src/provenance/file-name.ts`, because the place has the path. Verify with the tests of the names

## 3. The step

- [x] 3.1 Keep the facts inside `register-artifacts`, after the registration is `ok` (F12, F13, F14, F17). Verify with a refused registration, with a defect, and with no log
- [x] 3.2 Give the recorder to the step in `assembleCoreRuntime`. Verify with the typecheck, and with a process that stops before the facts are kept (F17)
- [x] 3.3 Verify a crash in the middle of the step, between a command and its record, and between the registration and its record, on the real engine (F16)

## 4. The recorder

- [x] 4.1 Make the rows of the facts one page at a time (F15). Verify with a list above one page, and measure 20,000 files

## 5. The looks (review round 1)

- [x] 5.1 Record real frames of the sandbox as fixtures, each with the versions on the host. Verify that the old `stepFacts` gives a wrong fact for them
- [x] 5.2 Take the versions after each landing and after each command, only for a host with a log (F5a, F5b, F5c, F14). Verify with a link, a crash, a replay, and an open that never answers. Measure 20,000 files on Node with 1 ms more for each open
- [x] 5.3 Write `stepFacts` over the looks (F1, F1a, F2, F4). Verify with the fixtures, and with the model of the disk with changes that no frame reports (F4a)
- [x] 5.4 Give the call record with an error too (F3). Verify with a deadline, and with a template that is refused after its script landed
- [x] 5.5 Use one generator for the pages of the recorder (F15)

## 6. The closed table of the reads (review round 2)

- [x] 6.1 Remove a reported read only for a row of the closed table, and make each read below a written folder unknown (F4, F4a). Verify with real frames of SQLite, of a program that no hook sees, of a file that becomes a folder, and of two folders that change places
- [x] 6.2 Verify each history against the model with each subset of the layers, with an open for a read and a write, and with two folders that change places. Give each exception a name (F4a)
- [x] 6.3 Keep no record of a command that no machine took (F3). Verify the two causes, in `execute_command` and in `run_template`
- [x] 6.4 Take a failed look as no look, and drop a path with a NUL (F5a, F19). Verify with an open that the disk refuses, and with a close that fails
- [x] 6.5 Take the secrets of a known form out of the command line of an entry (F18). Verify each form, and a command with no secret

## 7. A proof for each claim, and one place for the texts (review round 3)

- [x] 7.1 Remove a reported read only for a folder and for a file that the command made, and give the open of a write the reason `open-of-write` (F4). Verify with a real program that no hook sees, before a write
- [x] 7.2 Name a command as the writer only when the file is known as new (F1). Verify with a real database that came with its folder
- [x] 7.3 Give no known version below a folder that a command wrote after the version was found (F4a). Verify with a real program in the background that moves two folders
- [x] 7.4 Name a script only when a hook reports the read of it (F4b). Verify with a real command that only writes a script
- [x] 7.5 Verify each history against the model with programs that no hook sees, and give each lost read a named limit (F4a)
- [x] 7.6 Take the secrets of the listed forms out of each free text of an entry (F18). Verify each form with each character that ends a word of another grammar, at each level of a shell line
- [x] 7.7 Keep a path with a NUL out of the acts too, and name the call in place of the command line in the diagnostics (F19)

## 8. No end of a secret, and one rule for an old look (review round 4)

- [x] 8.1 Take the rest of a text away from its first secret on (F18). Verify each form in a line of a shell inside another one, each two forms in one line, and the time for a long text
- [x] 8.2 Use one rule for the age of a look, for a read and for a writer (F4c). Verify each history of two folders, and a real database whose folder came after a look at its path
- [x] 8.3 Keep the script that a command wrote itself as an unknown read (F4b). Verify the document of a real command that writes its script again after the run
- [x] 8.4 Drop a path with a NUL where the answer of the sandbox comes in (F19). Verify with an answer of the sandbox

## 9. The rest of the listed forms, and a folder with no watch (review round 5)

- [x] 9.1 See a name behind an arrow of R, and take each quote behind a `-u` option as a part of the user (F18). Verify each form in a line inside single quotes and double quotes
- [x] 9.2 Take no look before a command as a proof of the writer in a folder with no watch (F4c). Verify a real database that came to a folder above the limit of the watch, and each history of two folders with no watch
- [x] 9.3 Look at no path with more than 100 names (F20). Verify a path with 32,000 folders
- [x] 9.4 See the user of a `-u` option in each spelling, with a pattern that the engine of Bun never gives up on (F18). Verify each quote, separator, and user in each line of a shell, and a secret behind each long text

# Tasks

## 1. The names

- [x] 1.1 `queryReadEvidence` takes a time of the database as its reader, and one function gives that time. Tests of X4 with the clock.
- [x] 1.2 Move the place, the questions, and `decide` from `step-reads.ts` to `read-names.ts`. The tests of the step pass with no change.
- [x] 1.3 `turn-files.ts`: `ofCall` and `ofScript` name the reads of a turn. Tests X3, X4, X5, X7.
- [x] 1.4 A run agent with no thread (X13).

## 2. The tools

- [x] 2.1 `readFile` gives the part and the digest. Tests X10, against `head` and `tail`.
- [x] 2.2 `read_file`, `grep`, and `read_file_regions` give their reads in each agent. Tests X2 and X6.
- [x] 2.3 The script tools keep the version, the part, and the digest in their record. `measure_*` gives the version. Test X2.
- [x] 2.4 `draw_file_region`, `look`, `show`, and `render_template` give their reads. Each tool gives them also when its call fails after its read. Tests X2 and X6.

## 3. The loop and the scripts

- [x] 3.1 `settleCall` runs a call through `turnFiles.ofCall`. Tests: the result comes after the entry, and a script in the background has its entry (X1).
- [x] 3.2 Give the recorder to the scratch directory of a report session too, thus a second run of its script keeps its gap. Test: red first.
- [x] 3.3 `run_script` keeps `script_run`, or each nested read. Tests X8, X9, and X11, each one red first.

## 4. The wiring

- [x] 4.1 `assembleCoreRuntime` gives `turnFiles` to the turns and to the run agent. Test with the real assembly: four agents, one read each. A host with no log keeps nothing (X1, X12).
- [x] 4.2 Measure: the time of a call with a log, a script with 1,000 reads, and a search with 50 files. Write the numbers into the design.

## 5. The first review

- [x] 5.1 A file that a chat wrote has one name before the host stored it (X3), for a turn and for a step. Red first.
- [x] 5.2 A stop during the question for the start starts no tool (X14), in the loop and in a script. Red first.
- [x] 5.3 A nested call asks nothing, and the script keeps the reads at its end (X9). Red first.
- [x] 5.4 The table of a report whose derivation record fails is in the entry of its script (X8). Red first.
- [x] 5.5 Two versions of a file that nobody can name are two entries (X11), and a missing start matters only for an output of a step (X7). Red first.
- [x] 5.6 `onRead` is a required member, and each tool of the four agents is in a list (X1, X2).

## 6. The second review

- [x] 6.1 The name of a version comes from all reads of its reader (X3), for a call, a script, and a step. Red first.
- [x] 6.2 A download looks at each file before a conflict ends it (W6). Red first.
- [x] 6.3 A page after the end of a PDF does not remove the pages that the script got (X10). Red first.
- [x] 6.4 The start of a reader has one form in each session (X4), and the test of a late read waits for the close of the script (X9).

## 7. The third review

- [x] 7.1 A download looks at each file also after an error of the disk, and the agent gets the first failure (W6). Red first.
- [x] 7.2 A read of a script of a step that ends in a refusal comes to the collector of the step (X6). Red first.
- [x] 7.3 The test of the start of a reader examines the time zone (X4).

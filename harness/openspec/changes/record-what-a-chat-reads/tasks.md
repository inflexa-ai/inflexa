# Tasks

## 1. The names

- [ ] 1.1 `queryReadEvidence` takes a time of the database as its reader, and one function gives that time. Tests of X4 with the clock.
- [ ] 1.2 Move the place, the questions, and `decide` from `step-reads.ts` to `read-names.ts`. The tests of the step pass with no change.
- [ ] 1.3 `turn-files.ts`: `ofCall` and `ofScript` name the reads of a turn. Tests X3, X4, X5, X7.
- [ ] 1.4 A run agent with no thread (X13).

## 2. The tools

- [ ] 2.1 `readFile` gives the part and the digest. Tests X10, against `head` and `tail`.
- [ ] 2.2 `read_file`, `grep`, and `read_file_regions` give their reads in each agent. Tests X2 and X6.
- [ ] 2.3 The script tools keep the version, the part, and the digest in their record. `measure_*` gives the version. Test X2.
- [ ] 2.4 `draw_file_region`, `look`, `show`, and `render_template` give their reads, also when a drawing fails after its read. Tests X2 and X6.

## 3. The loop and the scripts

- [ ] 3.1 `settleCall` runs a call through `turnFiles.ofCall`. Test: one read in a turn and one in the background (X1).
- [ ] 3.2 Give the recorder to the scratch directory of a report session too, thus a second run of its script keeps its gap. Test: red first.
- [ ] 3.3 `run_script` keeps `script_run`, or each nested read. Tests X8, X9, and X11, each one red first.

## 4. The wiring

- [ ] 4.1 `assembleCoreRuntime` gives `turnFiles` to the turns and to the run agent. Test with the real assembly: four agents, one read each. A host with no log keeps nothing (X1, X12).
- [ ] 4.2 Measure: the time of a call with a log, a script with 1,000 reads, and a search with 50 files. Write the numbers into the design.

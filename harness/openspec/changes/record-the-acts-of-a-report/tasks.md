# Tasks

## 1. The key of a report tool (inflexa#1193, a commit of its own)

- [x] 1.1 A test in a real chat turn with background calls and no `stepKey`: the turn stops after the commit of the act and before the record of its step, then it recovers. For `start_report_session`, `add_block`, `remove_block`, and `record_report_version` (Y3). Each one fails first, and the report has the output.
- [x] 1.2 The key comes from `callKeyOf` and `ctx.turn`. The option `stepKey` of the three tools and `toolCallId` of the derivation record go away. The tests of 1.1 pass, and a test has one call id in two turns.

## 2. The transactions

- [ ] 2.1 `also` of `persistDocument`, `appendDerivation`, `saveRenderedView`, and `record`. Tests on Postgres for each: it runs after the act only, its `err` rolls the act back, and without it there is no transaction more (Y2, Y8, Y9).

## 3. The acts

- [ ] 3.1 The gateway and the assembly give the recorder and `also` to the report tools. The facts of the edits and of the title. Tests Y1, Y2, Y8, Y10, red first.
- [ ] 3.2 The facts of a derived table, a preview, and a version. Tests Y4, Y5, Y6, Y8, red first.

## 4. The reads

- [ ] 4.1 `onRead` of the resolver, and `recordingReads` in `look_at_block`, `preview_report`, and `record_report_version`. Tests Y7, red first.
- [ ] 4.2 `list_pinned_artifacts` says the header or the footer that it read. `GIVES_PINNED` goes away, and `record_report_version` moves to the tools that give content. Test Y7, red first.
- [ ] 4.3 Correct the false reason in the Risks of `2026-12-31-record-what-a-chat-reads/design.md`.

## 5. The whole path

- [ ] 5.1 One report session through the real assembly with a log: an outline, a derived table, a preview, and a version. The look has its test in `pinned-reads.test.ts`. The log has each entry in its order, and the test prints the entries one time for the report of the lane.
- [ ] 5.2 Measure the time that the log adds to an edit, a preview of a report with 100 files, and a version. Write the numbers into the design.

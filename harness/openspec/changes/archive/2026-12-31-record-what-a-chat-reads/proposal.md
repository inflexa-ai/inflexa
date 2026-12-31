# Proposal

## Why

The provenance log has each file that a chat wrote, but not what the chat read before it (inflexa#1106). Thus nobody can see which data an answer, a derived table, or a plan came from. A read outside a step is recorded nowhere today: not for a chat, a report session, a planner, or a run agent. A script of a chat has no entry at all, and the files that it derives have none.

## What Changes

- Each read of a file that an agent outside a step gets is an entry, with its turn, its call, its person, and its model. The loop keeps the reads that a tool says, and a test fails for a new tool that nobody listed as one that gives the content of a file or none.
- Each script of a chat and of a report session is an entry: the saved script with the role "script", the files that it read, the files that it derived, its tools, and its result. A script that a stop cut, or that failed, has its entry too.
- A script of an agent with no scratch directory (the planner and the run agent) keeps each nested read as a read of its own call, at the end of the script.
- A file has one name for a step and for a chat. The two use one function for the name.
- A read of a host tool says the part of the file that the tool read for its answer, and the SHA-256 of these bytes on the disk. A PDF has its pages and no digest. The data reader gives its bytes to nobody in the harness, thus its reads have only the version.
- `look`, `show`, `draw_file_region`, and `render_template` say the files that they read. A call that fails after its read says it too, because its reason can name a part of the file.
- The gap of a download comes only when a file can be in the project with no entry. A background write with no end keeps no long output.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `provenance-recorder`: what the log has of a script and of the reads outside a step.
- `script-tools`: the call record of a nested call has the version of each read file.

## Impact

- New: `src/execution/read-names.ts` (the names of reads, from `step-reads.ts`), `src/execution/turn-files.ts`, and `src/tools/lib/call-reads.ts` (the reads of a call in its call record).
- `src/state/read-evidence.ts`: the reader can be a time of the database.
- `src/loop/run-loop.ts`, `src/loop/tool-adapter.ts`, `src/tools/script/run-script.ts`, `file-tools.ts`, `data-reader-tool.ts`, `scratch.ts`, `src/workspace/filesystem.ts`, `src/tools/workspace/read-file.ts`, `grep.ts`, `file-regions.ts`, `src/tools/display/*`, `src/tools/knowledge/render-template.ts`, `src/tools/report-session/script-tools.ts`, `src/app/chat-turn.ts`, `src/agents/run-agent-turn.ts`, `src/runtime/assemble.ts`.
- `LoopOptions` gets one optional member, `turnFiles`. An embedder does not drive the loop.
- No table, no migration, no new dependency, no new setting. No host gives a log today. A host with no log gets no question more and no other result.
- The emit places of the old provenance stay as they are.

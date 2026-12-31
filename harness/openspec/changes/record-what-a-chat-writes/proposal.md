# Proposal

## Why

The provenance log has each fact of a run, but nothing of a chat (inflexa#1106). A person can ask a chat to write a file or to download one, and the log then does not say who made it. The provenance of today loses such a write in four cases: the call moved to the background, a stop cut the turn, a script ended before its nested call, or the process stopped. An entry is permanent, thus the log must have each write of a chat, or say that one can be absent.

## What Changes

- Each write of a file tool in a chat is an entry. The harness keeps the fact at the write, before the call gives its result. Thus the four cases above lose nothing.
- Each download is an entry, in a chat and in a step. The harness keeps the fact in the transaction of the ledger of the downloads.
- The start of a conversation and of a report session is an entry. Each turn of a conversation says it again, thus the log also gets a conversation that a host made with its own store.
- A call that can write files and that lost its process becomes a gap.
- A tool call has the turn of its loop and its own start. The facts need both.
- A script waits at its end for each write that it started. Until now it could end first, and then nothing runs the write again after a crash.
- On a host with a log, a background write that is still there after the drain of the shutdown writes no end. The next start ends it, thus each such call gets its gap.
- A second run of an edit also gives the notice of its file. Until now a crash could lose the notice.
- A transaction has a limit for each lock and for a silent session from its first fact on.
- The fact `turn_interrupted` goes away. It has no caller, and a stop cannot see that the process of a turn is gone.

The scripts of a chat and the reads of a chat come in the next change. An entry of a script holds its reads, and its first content stays for ever.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `provenance-recorder`: the facts of what a chat writes, and when they are kept.
- `script-tools`: a script waits for the file writes that it started.

## Impact

- `src/provenance/turn-call.ts` (new), `src/provenance/event-map.ts`, `src/tools/define-tool.ts`, `src/loop/run-loop.ts`, `src/loop/tool-adapter.ts`, `src/tools/script/run-script.ts`, `src/tools/workspace/mutator.ts`, `write-file.ts`, and `edit-file.ts`, `src/tools/knowledge/run-template.ts`, `src/tools/downloads/download.ts`, `src/state/downloads.ts`, `src/background/call-rows.ts` and `promote.ts`, `src/memory/thread-store.ts`, `src/app/chat-turn-workflow.ts` and `spawn-report-session.ts`, `src/tools/start-report-session.ts`, `src/agents/conversation-agent.ts`, `src/runtime/assemble.ts`.
- `ToolContext` gets one optional member, `turn`. A tool of an embedder that ignores it does not change.
- No table, no migration, no new dependency, no new setting, and no new durable operation. No host gives a log today, and a host with no log gets no other behavior but the end of a script and the notice of a second edit.
- The emit places of the old provenance stay as they are.

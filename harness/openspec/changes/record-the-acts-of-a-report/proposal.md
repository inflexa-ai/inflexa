# Proposal

## Why

The provenance log has the start of a report session and what its scripts read, but none of its acts (inflexa#1106). Thus nobody can see how a report came to its content, or which files stand behind a version. This is the last part of the recorder of the harness.

A call of a report tool can also do its act two times after a crash (inflexa#1193), because its key comes from a durable step, and a chat runs its calls outside of one.

## What Changes

- Each act of a report is an entry: each block that came, changed, moved, or went away, the title, each derived table, each preview, and each version. The entry is kept in the transaction of its act. Thus no act stands without its entry, and no entry names an act that rolled back.
- `look_at_block`, `preview_report`, `list_pinned_artifacts`, and `record_report_version` say which pinned files they opened, as each other tool. The exception for these tools in the specification goes away. Its reason was false: no entry of a report names a pinned file.
- `start_report_session`, the edits of a draft, `write_derived`, and `record_report_version` take their key from the turn and the call. The option `stepKey` of these tools goes away.
- After a restart, the notice of a lost background call says that the call can have made a part of its changes. Before, it said "Call it again if you still need it".

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `provenance-recorder`: the log has each act of a report, and the reads of the tools that show a report.
- `tool-rerun-safety`: the key of a report tool is the turn and the call.
- `background-calls`: the notice of a call with no result says that the call can have made changes.
- `provenance-seam`: an edit of a script stores no result, thus its events come one time.

## Impact

- `src/tools/report-authoring/authoring-tools.ts`, `src/tools/report-session/*`, `src/tools/start-report-session.ts`, `src/state/report-session-state.ts`, `src/state/report-versions.ts`, `src/app/report-session-runtime.ts`, `src/report-model/production-resolver.ts`, `src/report-model/reference-resolver.ts`, `src/agents/report-session-agent.ts`, `src/runtime/assemble.ts`, `src/background/kinds.ts`.
- `ReportResolverScope` gets the member `onRead`. A host that gives a resolver of its own must call it for each file that it opens. No known host gives one.
- The JSON of a derivation record has `callKey` in place of `toolCallId`. Only the tool that writes it reads it.
- No migration, no new dependency, no new setting, and no release of the kernel. No host gives a log today, thus no user sees an entry.
- The events of the old provenance stay as they are.

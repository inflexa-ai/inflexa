# Proposal

## Why

A chat learns what a person wants each time, for example a style of citations or a length. The chat agent gets these preferences, and the report agent does not. Thus the person says the same thing again in each report, where most of these preferences matter.

## What Changes

- A turn of a report thread gets a card with the preferences of the person: at its first turn, after a compaction, and after a change of the organization.
- The card holds the preferences alone. The analysis memory stays the frozen copy of the seed.
- The prompt of the report agent says how to use the preferences, and it states that the reference list has one form.

## Decisions

- **A live card, not a part of the seed.** The seed is a message that the transcript shows, and it is frozen at the anchor because it holds evidence. A preference is no evidence. As a card, it is also under the check that drops the preferences when the organization of the session changes.
- **The read that exists.** `MemoryPort.recall` in the user scope gives the newest active preferences. The port gets no new method, thus an embedder changes nothing.
- **The agent says what the report cannot do.** The bibliography record of a report holds a short citation and an identifier. It has no list of authors, no journal, and no volume, thus no style can come from it. The agent tells the person this limit.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `report-session-agent`: a report turn gets the preferences of the person, and the prompt says how to use them.

## Impact

- `harness/src/app/message-assembly.ts`, `harness/src/memory/render.ts`, `harness/src/prompts/report-session.ts`, `evals/cases/report.ts`, `evals/lib/`.
- No new dependency, no migration, and no change of a contract.

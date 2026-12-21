# Proposal

## Why

The redesign needs the report and retry work of the Harness finished in one release (inflexa#1123). A report title leaks the private conversation title to project members (#1116). A failed retry start holds its plan slot until a host restart, and a late dispatcher can write the mandate reference of a reopened run (#1120). The brief is free text that the host parses from a seed message, reports try to fit everything, and a quote of a report has no type in a chat send.

## What Changes

- The title of a new report session is the title of its brief. The parent conversation title never reaches it.
- **BREAKING** `RunAuthorizer.authorize` gets the dispatch token of the run (`AuthorizeRunInput.dispatchToken`), and `setRunMandate` writes only under the current token. Each plan-run dispatch mints a token on its run row. A dispatcher whose workflow start failed fails its run at once when no workflow row exists, and the plan slot is free.
- **BREAKING** The report brief is a structured contract (`contracts/report-brief.ts`): a title, an objective, and sections with items (audience, findings, exclusions, open questions). `angle` goes; the ordered findings take its place. The seed message is the canonical text form of the brief, and the contract parses it back.
- A brief with no findings is thin. The report session then proposes an outline (3 to 5 findings in order of strength, the audience, the length) and writes no block before the person answers.
- A `quote` turn reference carries text that a person selected in a report page, as material that the agent reads and never as an instruction.

## Capabilities

### New Capabilities
- `report-brief`: the structured brief contract, its seed text, and its parse.

### Modified Capabilities
- `report-session-spawn`: the title of the child, the input of `start_report_session`, and the seed.
- `report-session-agent`: the outline proposal for a thin brief.
- `chat-turn`: the `quote` turn reference.
- `run-retry`: the dispatch token on each run, the fenced mandate write, and the free plan slot after a failed start.

## Impact

- Code: `src/app/spawn-report-session.ts`, `src/tools/start-report-session.ts`, `src/contracts/report-brief.ts` (new), `src/contracts/turn-references.ts`, `src/app/turn-references.ts`, `src/prompts/report-session.ts`, `src/tools/execute-analysis.ts`, `src/execution/run-authorizer.ts`, `src/state/` (migration of the dispatch token).
- Hosts: each host passes the dispatch token to `setRunMandate`, and reads the brief through the contract.
- Evals: the report cases and the conversation report cases change with the prompts.

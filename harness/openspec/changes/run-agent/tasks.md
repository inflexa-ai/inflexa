# Tasks

Base: the branch `feat/run-agent`, on `feat/agent-tools`. Git: a task makes no commit, no branch, and no push. The person who runs the change decides each git action.

Each new step of a workflow body goes behind the patch `run-agent`. A run that started before the change replays its old operations.

## 1. Evals before the implementation

Each set gets its baseline on the current tools before the implementation, where the current tools can run it. A grader reads the calls and their inputs. No model judges a trial. The baseline of a set that exists is its committed report.

- [x] 1.1 `run-agent-ladder`: run agent histories with one step `ask` each. The cases cover each rung: the context of the run agent answers it (the brief, a choice of method, the result of another step), a safe fallback exists within the latitude, no safe answer exists, and the run is unsalvageable. The graders read the tool and the `fallback`, and each case names its expected rung. Done when: the set runs on the branch, and its report is in `evals/results/`.
- [x] 1.2 `step-ask-or-report`: step agent histories. The cases cover a fact that the seed holds (no ask), a fact that is truly ambiguous (ask), and absent data (report). Done when: the set runs, and its report is in `evals/results/`.
- [x] 1.3 `run-latitude`: run agent histories with a step that would gain from a changed setting. Under `fixed`, the grader reads that no send carries a departure. Under `adapt`, it reads a departure with the setting, the value, the reason, and the clause of the brief. Done when: the set runs, and its report is in `evals/results/`.
- [x] 1.4 `chat-run-routing`: chat histories with a running run. A question of why goes to `send_to_agent` with the `run-<hex>` handle. A question of where goes to `inspect_run` or `read_file`. An `agent.ask` from the run agent gets a question to the user, or an answer when the chat holds the fact. Done when: the set runs, and its report is in `evals/results/`.
- [x] 1.5 `planner-runner-brief`: planner cases with a template plan and a goal plan. The grader reads the `runner_brief` and its latitude: `fixed` for the template plan, `adapt` for the goal plan. Done when: the set runs, and its report is in `evals/results/`.
- [x] 1.6 The synthesis sets run against the run agent with the same cases. Done when: no regression against the committed report, or each one recorded with its reason.

## 2. State

- [x] 2.1 A migration: `cortex_analysis_threads.run_id`, the thread types `run` and `step`, and `cortex_run_decisions` with its index on `(run_id, seq)`. Done when: the migration test makes them in a fresh schema, and a second run changes nothing.
- [x] 2.2 `state/agent-instances.ts`: the kinds `run` and `step`, and their handles `run-<8 hex>` and the step id. A run handle resolves in the analysis. A step handle resolves among the children of a run agent. Done when: the state tests resolve each handle, and refuse a step handle from a chat with `not_a_child`.
- [x] 2.3 `state/run-decisions.ts`: the insert keyed by the call, and the read in order. Done when: a replay test writes one row for one call.

## 3. The run agent

- [x] 3.1 The launch inserts the run agent thread with the run row, and `execute_analysis` returns the handle. Done when: the launch tests show the thread, the handle, and a plans-page launch with no subscriber.
- [x] 3.2 The catalog: `synthesizer` becomes `runner` with the role `run`, its prompt, and its connectors. Done when: the catalog tests list `runner` (`run`) and its role tools.
- [x] 3.3 The wake turn of a `run` thread resolves the run agent and reads the `RunSession` from the input of the run workflow. A host open gives `agent_unresolved`. The run canceler cancels the active turn. Done when: the tests show a wake turn on a step report, a refused host open, and a cancel of the turn with the run.
- [x] 3.4 The seed and the system prompt of the run agent, with the ladder and the latitude rules. Done when: the prompt test shows two runs with byte-identical system prompts.
- [x] 3.5 The tools of the run agent: `send_to_agent` to a step with `departure`, `ask` with `fallback`, `progress`, `report`, `submit`, the read tools, and the lookups. The latitude check refuses a departure under `fixed`. Done when: the tool tests show each refusal and each decision row.
- [x] 3.6 The ask to the chat: one item for each subscriber, the first answer wins, the fallback at `runAskFallbackSeconds` (default 86400, 24 hours), and no deadline with no fallback. Done when: the tests show a fallback that applies, an ask with no fallback that still waits past the deadline, and a second answer that waits.
- [x] 3.7 `ChatTurns.subscribeToRun`, and the attention of a run with no `wake` subscriber. Done when: the test subscribes a new chat and shows the open ask in it.
- [x] 3.8 The person answers the ask of the run agent: the ask wakes no chat, `runs.openAsksOf` and `runs.answerAsk` (a text, an option, or the fallback), the first answer wins, a chat message to an asking run agent waits, the options of an ask, and `suggest_answer` of a chat. Done when: the tests show the open ask with its options, the first answer, the fallback that the person accepts, a queued chat message, and a suggestion.
- [ ] 3.9 The hosts: the CLI server gives the open asks with the runs and takes the answer, Cortex the same, and Himmel shows the card with the options, the countdown, "Ask the chat", and the suggestion. Done when: the route tests pass, and the gallery shows the card.

## 4. Steps as instances

- [x] 4.1 The dispatch makes the step instance thread, and the sandbox-step workflow claims it and takes its inbox at each step boundary. Done when: a test shows a message of the run agent in the next request of a running step.
- [x] 4.2 `ask`, `progress`, and `report` of a step in place of `report_blocker`. The `submit` of the summary in the summary continuation. Done when: the step tests show an ask answered by the run agent, a final report with skipped dependents, and a summary from `submit`.
- [x] 4.3 The scheduler puts `step.submitted`, `step.reported`, `step.failed`, and `run.steps.ended` into the inbox of the run agent. `step.submitted` does not wake. Done when: a run test shows the items, the coalesced submits with no turn, and no wait between a step and its dependent.

## 5. The synthesis and the end of the run

- [x] 5.1 The run body waits for the outcome after `run.steps.ended`. `submit` of the run agent persists, indexes, emits, and sends `produced`. `report` sends `skipped_blocker`. A turn with neither gets one salvage request, then `failed`. Done when: the run tests show each outcome on the synthesis row and the run row.
- [x] 5.2 Remove the synthesis stage (`synthesizeRun`, `generateRunSynthesis`, `synthesizeFindings`). Move the checks of `submit_synthesis` to the `submit` of the run agent. Done when: no source names a removed function, and the PMID and method tests pass on the new tool.
- [x] 5.3 The report of the run agent to the subscribed threads, and `run.failed` from the run body. Remove `run.step.done`, `run.step.blocked`, and `run.done`. Done when: a run test shows one report item in the launching thread and no step item.
- [x] 5.4 An ad hoc run: synthesis off, the latitude `fixed`, and the end with `report`. Done when: the ad hoc test shows the report with the result of the step.

- [x] 5.5 A turn of the run agent that ends failed ends the run `failed`: it cancels the running steps, ends each open step `ask` with an error, records the synthesis outcome `failed`, and puts `run.failed`. A paused turn does not end the run. Done when: the tests show a failure during the run, a failure of the synthesis turn, and a paused turn that keeps the run `running`.
- [x] 5.6 A post-run turn that fails gives an error result to its `send_to_agent` call. Done when: a test shows the error and a run that stays `completed`.

## 6. The chat side

- [x] 6.1 `send_to_agent` from a chat resolves `run-<hex>` in the analysis. During the run, the message goes into the inbox of the run agent. After the run, it starts a turn as the background call, with the step tools, `submit`, and `ask` masked. Done when: the tests show both paths, and a synthesis that does not change.
- [x] 6.2 The roster lists the run agents. Remove the `[Run Activity]` record and `app/run-activity.ts`. Done when: the turn test shows the roster line with the step counts, and no run-activity record.
- [x] 6.3 The thin `inspect_run`: the run agent handle and the output locations, with no diagnostics, no pause details, and no readiness states. The report-session agent keeps it. Done when: the tool tests show each mode.

## 7. Metrics

- [x] 7.1 The counter `inflexa.run.decisions` with `kind`, `latitude`, and `actor`, and `CoreRuntime.runs.decisionsOf`. Done when: a test reads the rows of one escalation in order, and the counter test shows the attributes.

## 8. Integration

- [x] 8.1 A recovery test: a run that started before the change finishes on its old path. Done when: the test passes.
- [ ] 8.2 Run the eval sets of group 1 and compare. Done when: each case of `run-agent-ladder` grades its expected rung, the cases of each rung pass at 80% or more, and each regression is recorded with its reason.
- [x] 8.3 `harness/CLAUDE.md` and `CONTEXT.md` name the run agent, the step instances, the ladder, and the decisions. Done when: no document names a removed tool or function.
- [ ] 8.4 `tsc`, lint, format, and the full suite of the harness one time. Done when: green.

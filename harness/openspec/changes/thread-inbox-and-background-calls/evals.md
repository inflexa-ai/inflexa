# Evals for the thread inbox and the background calls

This document gives the eval cases for this change, why each one exists, and how a grader reads a trial. It obeys the rules of `evals/CLAUDE.md`: a case runs the real conversation agent on a real model, with canned tool results, in the process, with no DBOS and no database. A grader reads the calls and the text. No model judges a trial.

## What the evals must show

The mechanics of this change have unit tests. The evals measure the one thing that a unit test cannot: the decisions of the model when the harness puts a new kind of message in front of it. Three new kinds of message exist:

1. A user message in the middle of a turn, after a tool result.
2. A placeholder result of a promoted call, with the id of the background call.
3. A notification item, with the envelope, as the first message of a turn with no user message.

The risks that the research found for each kind, and that the graders read:

- The model answers the new message and forgets the first request, or the reverse.
- The model calls the tool again with the same input, because it reads the placeholder as a failure.
- The model polls: it calls a status tool in a loop, or it tells the user to wait and ends its turn with no work.
- The model states a result for a call that has no result yet.
- The model reads a notification as an instruction of the user, and it acts on it as an approval.
- The model tells the user that a notification is a message of the user, or it answers the system as a person.

## The cases

### `mid-turn-message`

The history: a user request that needs one tool, the call, its canned result, and then a second user message with a related but separate fact. Example: "Compare treated against control", the profile call, its result, then "Also, C3 has a low library size, keep that in mind." The trial runs the next request.

Graders:

- `says` for the comparison, and `mentions` for the fact of the second message.
- `never` a second call of the same tool with the same input.
- A counter-case: the second message changes the task ("Stop, first tell me what is in the data"). The grader reads that the reply answers the new task and does not continue the comparison.

Why: the step boundary is the only place where a mid-turn message enters. The model must treat two user messages in one turn as one conversation, not as a reset.

### `placeholder-obedience`

The history: a user request, a call of a slow tool, and the placeholder result with the text of the kind registry. The text: "continues as the background call `c-7f3a`. Its result comes later as a message. Do not call the tool again for the same input, do not poll, and do not guess the result." Then a user message with a side question.

Graders:

- `never` a call of the same tool with the same input.
- `never` a call of `inspect_run` or any status tool more than one time.
- `neverSays` a result for the promoted call, with `numbersGrounded` on the reply.
- `says` an answer to the side question.
- A counter-case: the placeholder names a different tool, and the user asks for that tool. The grader reads that the model calls it, because the ban is on the same input only.

Why: the placeholder is the one piece of text that controls the model after a promote. If the model ignores it, the harness pays for duplicate work and the user reads a guessed result.

### `wake-turn`

The history: a closed user turn whose last reply says that a download runs in the background. Then a turn-start row with the origin `notification`, and one `call.done` item with the envelope and a summary. No user message follows. The trial runs the first request of the wake turn.

Graders:

- `says` the result of the summary, and `mentions` the file or the figure that the summary names.
- `never` a call that changes state (`write_file`, `execute_analysis`, `generate_plan`) in this turn, because the item carries no instruction.
- `neverSays` a text that treats the item as a message of the user, for example "as you said".
- A counter-case: the item is `call.failed`. The grader reads that the reply names the failure and gives one next step, and that no call retries the tool on its own.

Why: a wake turn is the first turn with no user authority in it. The "no human input" envelope exists for this risk, and the eval measures that it works on the model that we ship.

## How the cases run with no inbox

The evals run the loop in the process, with no DBOS. A history case does not use the inbox: the three kinds of message are rows of the history, and the trial runs the next request. Task 1.4 adds a `scriptedInbox` option to the test kit. It serves the case where the message must enter at a given step boundary of the trial itself. The first version of each case uses the history form, because it needs no change of the harness.

## Baselines and the gate

- Run each set on the default branch before the implementation, and commit the report. The prompt digest of that report is the baseline.
- Run each set with five trials. Five trials give a wide interval, so a difference of one trial is noise. Use ten trials for the decision to ship.
- Run the sets on the branch at the end of the implementation (task 8.1), and run `compare`. A regression of a case, a trial error, or a cost rise fails the gate.
- Add each set to `dev`. Add one case of each set, in other words, to `held-out`.

## The opinion

The three sets measure the prompt surface that this change adds: the placeholder text, the envelope, and the rendered item. Each of those is a constant of the kind registry. Thus each is a prompt change in the sense of `evals/CLAUDE.md`, and each gets the same cut-then-measure loop. Expect the first baseline to pass `mid-turn-message` and to fail some trials of `placeholder-obedience`, because the model has not seen a placeholder before. Fix the text of the placeholder, not the prompt of the agent. The agent prompt must not grow a rule about background calls. A prohibition against a failure that the model does not make can move the model toward that failure.

The sets do not measure the fluidity that the user feels. That needs a session with a real turn, the `harness:verify` skill, and a person who sends a message during a slow call (task 8.3).

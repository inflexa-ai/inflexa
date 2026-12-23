# Design

## Context

The pane holds the direct actions of a run: resume, hold, answer, and cancel. Each one calls the server, blocks a second action while it waits, and shows a refusal in the header of the pane. The retry takes the same form.

## Decisions

**The key is `r`, the key of resume.** Resume needs paused work, and only a run that did not end has it. The retry needs a run that ended. The two actions never show at the same time, and `r` always means "make this run go on". If the pause list is older than the status of the run, resume wins, because the server refuses a resume that is too late and starts nothing.

**No confirmation.** Cancel asks, because it ends work. A retry starts work, as the approval of a plan does, and the person can cancel it.

**One attempt id for each opened run.** The id becomes the id of the new run, and the server gives the same run for the same id. When the answer is lost, a second press thus opens the run that started, and starts no second one. The pane makes a new id when it opens a run again.

**The request names no thread.** The server then uses the thread that launched the source run. The end of the new run thus goes to the chat that asked for the work, and not to the chat that is open now.

**A late answer gives a notice only.** When the person opened another run before the answer, the header of that run belongs to that run. The notice still tells what the retry did, because a new run can cost money.

**The pane shows the message of the server for a refusal.** Each refusal of the route has a message for a person, thus the pane holds no second list of texts.

## Risks

- A run whose plan is gone has the retry, because its row keeps the plan id. The server refuses it with a message.

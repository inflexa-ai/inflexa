## MODIFIED Requirements

### Requirement: Each kind has one source

The kinds MUST be a closed list, and each kind MUST come from one source:

- `runStarted`: each run, at its start, with `runId`, `planId`, and `title`. The person is the one who started the run.
- `runEnded`: each run with an end time and the status `completed`, `partial`, `failed`, or `canceled`, with the same fields and `status`.
- `reportDrafted`: each report version of a live thread, at its first record, with `threadId`, `versionId`, and `title`. The person is the owner of the thread.
- `findingAdded`: each finding of the evidence log whose confidence is not `low`, with `entryId`, `title`, `text`, `verdict`, and `runId`. The person is the author, when the author is a person.
- `planApproved`: each run whose row holds the time of an approval, at that time, with `runId`, `planId`, and `title`. The person is the one who approved the plan.
- `runPaused`: each record of a pause of a run, at its time, with `runId`, `planId`, `title`, and `cause`, the kind of the cause. The person is the one who started the run.
- `figureSaved`: each output of a step that is a figure, with `path`, `runId`, and `stepId`. The person is the one who started the run.
- `fileWritten`: each item of the origin `thread` whose first write came from a `conversation` thread, at the time of that write, with `path` and `threadId`. The thread is the one of the first write, and the person is the owner of that thread. A script that `run_script` saved MUST give no event.

The `title` of a run MUST be the trimmed title of its plan, or `null` when the plan has no title that is text.

#### Scenario: A run that runs

- **GIVEN** a run with the status `running`
- **WHEN** a host reads the timeline
- **THEN** the run gives `runStarted` and no `runEnded`

#### Scenario: A report whose thread is deleted

- **GIVEN** a report version of a deleted thread
- **WHEN** a host reads the timeline
- **THEN** the version gives no event

#### Scenario: A finding of low confidence

- **GIVEN** a finding with the confidence `low`, and a question
- **WHEN** a host reads the timeline
- **THEN** neither gives an event

#### Scenario: A finding of an agent

- **GIVEN** a finding whose author is an agent of run `r-1`
- **WHEN** a host reads the timeline
- **THEN** the event has `runId` `r-1` and `userId` `null`

#### Scenario: An item that is not a figure of a step

- **GIVEN** a table of a step, a step summary, and a listed input
- **WHEN** a host reads the timeline
- **THEN** none of them gives an event

#### Scenario: A plan that a person approved

- **GIVEN** a run that an approval of `u1` started, and a run that the agent started
- **WHEN** a host reads the timeline
- **THEN** the first run gives `planApproved` with `userId` `u1` and `runStarted`, and the second run gives only `runStarted`

#### Scenario: A run that waited for a person

- **GIVEN** a run that paused with the cause `host`, and that a person resumed
- **WHEN** a host reads the timeline
- **THEN** one `runPaused` names the run, the title of its plan, and the cause `host`

#### Scenario: A file that two chats wrote

- **GIVEN** a file that a chat of `u1` wrote, and that a chat of `u2` wrote again later
- **WHEN** a host reads the timeline
- **THEN** one `fileWritten` has the path, the thread and the time of the first write, and `userId` `u1`

#### Scenario: The scripts of a chat and the files of a report session

- **GIVEN** a script that `run_script` saved, a table that the script derived, and a derived file of a report session
- **WHEN** a host reads the timeline
- **THEN** only the table gives `fileWritten`

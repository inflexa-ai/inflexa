# analysis-timeline Specification

## Purpose
What happened in an analysis: its runs, its reports, its findings, and its figures, as one list of events in pages. Each host shows the same events in the same order, and continues with the same cursor.

## Requirements

### Requirement: One page gives the newest events of an analysis

The state module MUST export `queryAnalysisTimeline`, which takes a `Querier`, an analysis id, a limit, a set of kinds, and an optional cursor. It MUST give `{ events, nextCursor }` with at most `limit` events, newest first by time and then by event id, both descending. `nextCursor` MUST be `null` on the last page. Only events of the given analysis and of the given kinds MUST be on a page. An empty set of kinds MUST give an empty page. The host gives a limit of 1 or more. The read MUST be one SQL statement, and each source MUST be cut to `limit + 1` rows before the sources merge. A failed query MUST ride the error channel as a `DbError`.

Each event MUST carry `id` (`<kind>:<key>`), `kind`, `at` (ISO 8601 with microseconds), and `userId` (the person behind the event, or `null`).

#### Scenario: Events of each source in one order

- **GIVEN** an analysis with a run that ended, two findings, two figures, and a report
- **WHEN** a host reads a page that holds them all
- **THEN** the events are newest first across the sources, and `nextCursor` is `null`

#### Scenario: Only the selected kinds

- **WHEN** a host reads with the kinds `figureSaved` and `reportDrafted`
- **THEN** the page holds only figures and reports

#### Scenario: Another analysis

- **GIVEN** events in two analyses
- **WHEN** a host reads the timeline of one
- **THEN** no event of the other analysis is on the page

#### Scenario: No activity

- **WHEN** a host reads the timeline of an analysis with no event
- **THEN** the page is `{ events: [], nextCursor: null }`

#### Scenario: An analysis with many figures

- **GIVEN** an analysis with 5,000 figures
- **WHEN** a host reads a page of 50
- **THEN** the page holds the newest 50 and a cursor

### Requirement: The cursor continues after the last event of a page

`nextCursor` MUST be an opaque text that names the last event of the page. A read with it MUST give the events after that event, thus the pages hold each event exactly one time, also for events with the same time. An event that arrives later MUST NOT change an older page. A cursor that does not decode MUST give the error `invalid_cursor`, and MUST NOT reach the database.

#### Scenario: The pages hold each event one time

- **GIVEN** seven events, and a limit of 3
- **WHEN** a host reads each page with the cursor of the page before
- **THEN** the pages hold 3, 3, and 1 events, and no event two times

#### Scenario: Events with the same time

- **GIVEN** four events with the same time
- **WHEN** a host reads pages of one event
- **THEN** the pages hold the four events in descending order of their ids

#### Scenario: A new event between two reads

- **GIVEN** a cursor of the first page
- **WHEN** a new run starts, and a host reads with the cursor
- **THEN** the page is the same as before the new run

#### Scenario: A bad cursor

- **WHEN** a host reads with a cursor that is not base64url of `<microseconds>:<id>`, or whose time is not a `bigint`
- **THEN** the result is the error `invalid_cursor`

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

# Design

## Context

`cortex_plans` holds the analysis of a plan, not its chat. `approvePlan` refuses a dead thread and a replaced plan, and it starts a plan at most one time for each view. `cortex_paused_work` holds one row for each workflow that waits, and the row goes when the wait ends. The timeline is one statement with one branch for each kind, and each branch is cut before the merge.

## Decisions

### 1. The planner writes the thread of its session

The turn of a planner runs in its own thread, but the call keeps the session of the parent. Thus `ctx.session.scope.threadId` is the chat, for a planner with and without an instance. `upsertPlan` takes the thread as an optional value.

The plan of an ad hoc run names no thread. It gets its run at once, and a launch that the host refused must not leave a plan that waits.

The column has no foreign key, the same as `cortex_runs.thread_id`. Only the purge deletes a thread, and it deletes the plans too.

### 2. "Waits" is the rule of the approval, with a limit for a silent chat

A plan waits as long as `approvePlan` starts its first run: no run names it, no plan of the same analysis names it as its parent, and its thread is live. A message after the plan does not end the wait, because a person can ask about the plan first. A plan of a chat with no message for 14 days does not show. The rule is in the read and not in each host, because a host that drops entries of a page gives short pages, and two hosts can differ. `approvePlan` still starts such a plan from its chat, and a new message shows it again. The clock is the one of the database, which also stamps the messages.

The person is the owner of the thread. The read takes the list of analyses that the host already checked.

The order is the creation time and then the plan id, both descending, and the cursor holds the two values.

### 3. The time of the approval goes on the row of the run

The launch transaction already holds the time (`approvedAtMs`) and the person (`user_id`). One nullable column makes the event exact. A run that a tool call or a retry started has no time, the same as it has no `approve-plan` event.

Rejected: a read of the `data-plan-approval` parts, because it scans the messages of each thread. Rejected: the start of the run as the time, because it says that each run had an approval.

### 4. A run pauses one time, not one time for each step

`recordPause` writes a row of `cortex_run_pauses` when the run goes from "no wait for a person" to "a wait for a person". The condition is the one that says that the credential of a run is suspended: a live workflow of the run waits in `paused`, and no resume reached it. The read of the credential and the record use the same SQL text, thus the two cannot differ.

Two steps can pause at the same time. The record locks the row of the run first, and then it reads the condition in a new statement. Thus the second step sees the row of the first one.

A resume sends its message to each waiting workflow. A step can wake and pause again before a sibling removed its row. The sibling has the message of the resume, thus it does not count, and the new pause leaves a record.

A pause with no run session holds no credential suspended, thus it leaves no record. In production, each pause of a run has a session.

The record references the row of its run and goes with it. During an upgrade, a purge of the earlier release does not know the table, and without the reference its records would stay. The key starts with the run id, thus the delete of a run finds its records in the index.

The record keeps only the kind of the cause. The live pause shows the URL of an MCP server or the reason of the host to the person who must act. After the resume, no reader needs them.

The write is inside the recorded step of the pause, thus a paused workflow replays with no `DBOS.patch`. The key of the record is the topic of the pause, thus a step that runs again after a crash writes no second record.

A wait in `retrying` leaves no record, because a timer ends it and no person must act. A hold moves such a wait to `paused`, and then it leaves one. The time of the record is the time of its write, not `pausedAt`: a held wait keeps the `pausedAt` of its start.

`cortex_paused_work` and its rows stay as they are, because a recovery reads them.

### 5. A file of a chat is an item of a chat thread

`cortex_items` keeps the time of the first write of a file. Its `thread_id` is the thread of the last write, the same owner that the notice of the host receives. Two chats can write one path with `write_file`, thus the two values can come from different persons. A new column `first_thread_id` gets the thread at the insert, and no later write changes it. A row from before the change has none, and it gives no event.

The branch takes the items of the origin `thread` whose first thread is a `conversation`. The files of a report session are parts of a report, and `reportDrafted` tells about it.

`run_script` saves each script that it runs under `conversation-sessions/<thread>/scripts/`. These scripts give no event, because the person did not ask for them. The tables that a script derived give one.

### 6. The cost of the new kinds, and no index for them

Measured on Postgres 18, warm, the median of 7, with the default settings. The analysis has 1,000 approved runs, 1,000 pauses, and 5,000 chat files, half of them scripts. 20 equal analyses are beside it. A page has 50 events.

| Read | Time |
| --- | --- |
| `planApproved` | 0.3 ms |
| `runPaused` | 0.4 ms |
| `fileWritten` | 1.5 ms |
| The five older kinds | 1.2 ms |
| Each kind | 3.7 ms |

A second page costs the same.

`fileWritten` asks for `run_id IS NULL`. The check of the table says it for each item of the origin `thread`, but the check is `NOT VALID`, thus the planner cannot use it. Measured with `EXPLAIN (ANALYZE, BUFFERS)` for 1,000 chat files beside 100,000 step outputs of the same analysis:

| Condition | Time | Buffers | Scan of `cortex_items` |
| --- | --- | --- | --- |
| Without `run_id IS NULL` | 18 ms | 1,569 | a parallel sequential scan, which removes 100,000 rows |
| With `run_id IS NULL` | 0.5 ms | 18 | an index scan of `idx_cortex_items_run` on the owner and the null run |

Thus the cost grows with the session files of the analysis, and not with its step outputs.

### 7. The waiting plans come first, then their chats

The statement finds the plans with no run and no newer plan. Then it reads the newest message of only the chats of these plans. It reads the title only for the plans of the page.

Measured with `EXPLAIN (ANALYZE, BUFFERS)` on Postgres 18, warm, the median of 7, for the first page of 50. The list has 200 analyses with 50 plans each. 100,000 plans of other analyses and their runs are beside them, and each chat has 50 messages. The two forms gave the same rows.

| Chats in each analysis | Plans that ran | Other runs in each analysis | Chats first | Plans first |
| --- | --- | --- | --- | --- |
| 5 | none | none | 92 ms, 97,086 buffers | 18 ms, 26,800 buffers |
| 50 | none | none | 38 ms, 91,450 buffers | 45 ms, 63,007 buffers |
| 5 | 95 % | 1,000 | 143 ms, 339,614 buffers | 20 ms, 7,264 buffers |
| 50 | 95 % | 1,000 | 42 ms, 72,395 buffers | 14 ms, 34,638 buffers |

Rejected: the chats first. The planner expected one row, thus it read the plans of an analysis again for each of its chats. It also took the index on the analysis for the runs, and filtered by the plan. In the chosen form, the statement reads each plan one time, and with many runs the planner takes `idx_cortex_runs_plan`. Thus no new index is necessary.

The chosen form is slower only when each of 10,000 chats has a waiting plan. No person has that many.

## Risks

- A closed client fails on an unknown kind. The proposal names the break, and the local API raises its version.
- The lock of the run row waits for a status write of the same run. Both are short. The purge deletes the row of the run, and its records go in the same statement, thus the order of the locks is the same.
- The read of the waiting plans looks at each plan of the listed analyses before it cuts the page. Its cost grows with their count (decision 7).

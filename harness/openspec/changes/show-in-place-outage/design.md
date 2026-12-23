## Context

`waitOut` waits in a replay or inside a step, thus it can call no function of DBOS. It polls the database each 2 s.

## Decisions

**1. The row of the pause table, written with plain SQL.** `cortex_paused_work` has one row for each workflow, and the list, the resume, and the stop read it. A second table would double each of them.

**2. The topic tells the two kinds of a row apart.** A recorded pause has the topic `pause:<uuid>`, and a wait in place has `in-place:<uuid>`. The write changes only a row whose topic starts with `in-place:`, and the clear deletes only such a row. Thus a step in `paused` that recovers in an outage keeps the row that its replay comes back to. Each wait has a new uuid: the message of an old resume stays in `dbos.notifications`, and it must not end a later wait.

**3. The row holds `attempt` 0 and no run session.** The clients draw the delays of a recorded pause (1, 5, 15, and 30 minutes) from `attempt`. The wait in place has delays of at most 1 minute, thus 0 is the nearest. With no run session, a resume renews no credential, and the work does not read as suspended.

**4. The first attempt that passes clears the row, also when it never waited.** The process that wrote the row can be gone, and the new one cannot know. The cost is one delete by primary key for each build in a replay and for each first read.

**5. The poll reads the messages of the person.** `resume` and `hold` send a DBOS message to the topic of the row, and nothing receives it in place. The poll reads `dbos.notifications` by the key of the message, as `readRunCredentialState` does. A resume ends the delay. A hold writes the row as `paused` with no `retry_at`, and the wait then ends only with a resume or a stop.

**6. A write needs a live workflow.** A stop deletes the rows of the work. The write reads the state of the workflow in the same statement, thus a wait that a stop ended cannot write the row again.

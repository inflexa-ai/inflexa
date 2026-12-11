# Design

## Context

`readThread` takes `options.after` as its position. Two places then use its turn: `followTurn` reads the stream, the status, and the outcome of the turn, and `nextTurn` reads the start time of a turn that has no record. A read also takes the claimed turn of the thread, when it starts with no cursor and after each turn.

A turn can have no record: the claim comes first, then the workflow, then the record at the first write. A turn that fails before its first write never gets a record.

## Goals / Non-Goals

**Goals:**

- One check, at each place where the read takes a turn that is not a record of the thread: the cursor, the claimed turn at the start, and the claimed turn after a turn. The code after the check uses the turn with no more checks.
- Each cursor that the harness gave continues to work.

**Non-Goals:**

- A new shape of the cursor. A client can hold a cursor of an earlier version.
- A change of a host.

## Decisions

### What shows that a turn is of the thread

The check looks at two sources:

1. The record of the turn in the thread. Only the turn writes it.
2. The input of the workflow of the turn. Each kind of turn names its thread and its analysis in one place:
   - a turn of a chat, or a wake turn of a run agent: `threadId` and `analysisId`, beside a `turnId`
   - the turn of a step: `instance.threadId` and `analysisId`
   - the turn of a planner, of an analogy agent, or of a run agent after its run: `payload.instanceThreadId` and `scope.analysisId`

The input is necessary, because a turn can end with no record and release the thread: a refused turn, a stop from another process, a step, or a planner that ends before its run. The input never changes.

The thread must also have a row that is not archived, and the analysis of the row must be the analysis of the input. Each start path makes the row before it starts the workflow: the open of a chat turn, the start of an instance, and the launch of a run.

The claim of the thread is no source. It names a turn, and not the workflow of the turn. A claimed turn with no workflow has no frame to give. Thus a read with a cursor of that turn starts before the first turn, and it gives the claimed turn from its start when its workflow exists. The harness gives `turn-started` only for a turn with a record or a workflow, thus it never gives such a cursor.

The `scope.threadId` of a child does not count: it names the thread of the caller, not the thread of the instance.

The check uses the reads that the harness has. It adds no query and no index. It runs one time for the cursor, one time for an active claimed turn at a start with no cursor, and at each later look at a claimed turn with no record.

Alternative: a rule on the format of the turn id. The id is opaque, and it does not give the thread.

### A turn that nothing shows

A turn with no record, whose workflow the store does not hold, has no source. The read then treats the cursor as a cursor that it cannot use (next section).

### What a cursor that the read cannot use gives

The read continues as a read before the first turn: `turnId: null`, `frameOffset: -1`. It keeps `itemSeq`, `callSeq`, and `partSeq`, because they are values of one sequence of the database, and each query on them has the thread in its filter.

- It is no error. A client opens the stream again with the same cursor after an error, thus an error gives a loop of reconnects. The read stays open, and the cursor of each event names a turn of the thread, or no turn.
- It loses no turn that has a record, and no claimed turn. A start at the turn in flight, as with no cursor, loses each turn that ended after the cursor.
- It can give a turn that the client has already. A client keys each message by its id, thus a repeat changes nothing.

Alternative: refuse the cursor in each host. Each host then needs the same check and the same two sources.

## Risks / Trade-offs

- [The read of a long thread starts at its first turn] → A read from before the first turn streams one turn at a time, and only a cursor that the read cannot use starts it.
- [The kept sequences of a cursor of a different thread can be after older items, calls, and parts of this thread] → The values come from one sequence of the database, thus each change after the cursor still comes.
- [A turn that has no record, whose workflow is gone] → The safe read above.

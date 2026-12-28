# Design

## Context

`pg-protocol` reads the field `S` of an error, which the server translates. It drops the field `V`, which is always in English (https://github.com/brianc/node-postgres/issues/3827). Thus no field of the error says in each language that the server refused or ended a session. `REVOKE CONNECT` gives 42501, which is also the code of a statement with no permission. Thus the code does not say it either.

## Goals / Non-Goals

**Goals:**

- No fact is lost because of a refused login or an ended session, whatever the code and the language are.
- A refused row still does not wait.
- A kept fact still costs one statement.
- The end of a session never stops the process of the host, whatever pool the host gives.

**Non-Goals:**

- The other reads and writes of the recorder. Their error is a wait already: the facts stay in the table until the next pass.

## Decisions

### The login and the statement are two calls

`pool.query` is a login and then a statement, and its error does not say which one failed. `record` now takes a session with `pool.connect`, and then it sends the insert on it. An error of `connect` is a wait. It says nothing about a row, because the server never saw one.

- Before, a login with a wrong password was a wait because of its code. Now each error of `connect` is one, with no look at its code.
- A login that the server never accepts makes each caller wait until the harness stops. Nothing else of the harness works without the database either.

### Only a session that answers can refuse a row

After an error of the insert that is not in the list of the errors that can pass, the recorder sends one more statement on the same session. When the session answers, the server refused the rows. When the extra statement fails, for whatever reason, nothing shows that a later try cannot pass, thus the caller waits. A session that the server ended always fails it. In the transaction of an act, `ROLLBACK TO SAVEPOINT` is that statement already, thus the two ways have one rule (`refusalOf`).

- The extra statement comes only after a refusal. A kept fact has the same cost as before.
- The statement goes to the same session, and not to the pool. The pool can have another session that still answers while the server refuses each new login.
- The caller and the diagnostics get the error of the insert, and not the one of the extra statement, because the first one has the reason of the server.
- A list of codes alone is not sufficient, because a list that misses a code loses a fact.
- The list stays beside the extra statement, for the errors after which the session still answers. A statement that a time limit stops has the code 57014, and its session goes on.
- A pooler can keep its client when its own login or its own session to the server fails. The next statement then goes to another session, and it answers. Thus the list has the classes 08, 28, 3D, and 57, and the codes 25P03 and 25P04. An insert on a correct session never gives one of them for a row. PgBouncer in transaction mode ends its client in these cases, and it lost no fact (28000, 28P01, 42501, 55000, 25P04).

### One listener at the pool

`pg.Pool` listens to the `error` event of a session only while the session is idle. A session that ends while the harness uses it gives that event, and with no listener the event stops the process of the host. `createPool` added a listener, but `bootHarness` takes any pool, and each transaction and the migrations hold a session of it. Thus one function, `listenToSessions`, has the rule, and `createPool` and `bootHarness` call it.

- A listener in each place that holds a session is the rejected alternative. Each new place can forget it, and a session that ends in the same read as its login ends before that place gets it.
- The event is `acquire` and not `connect`, because a host can open a session before the boot.
- `createReadPool` keeps its own listener, because a host can give it a pool that nothing listens to. The listener for the signals keeps its own one, because it replaces the session.

### A signer that throws

A signer is code of a host. When it throws, or when its promise rejects, no new request for a signature of the page starts, as after an `err`. A request that runs already can end. The recorder sees a throw only after the queue started its 8 requests, thus a page makes 8 requests in each case.

## The responsibility map

These rows replace the rows with the same number in the design of `prov-event-store`, and L18 and L19 are new. The other rows stay.

| # | Rule | Place | Test (`recorder.test.ts`) |
| --- | --- | --- | --- |
| L6 | A wait only for a login that fails, for a session that ends, and for an error that a later try can pass | `insertOnce`, `refusalOf`, `isTransient` | Four real logins that the server refuses (28000, 42501, 55000, 22023) and a real session that it ends, with 25P04 and with a code that no list has, each one with a translated severity. The same end in the transaction of an act, which then fails with the error of the server. Each code and each class, a constraint, a statement with no permission, a `RangeError`. A stop during the wait, with a last try that fails and with one that keeps the fact |
| L15 | The recorder stops after the producers and before the pool. After its limit it starts no append, no signature, no analysis, and no pass. A statement and a signature that run already can end | `runtime/boot.ts`, `answerOf`, `send` | No change |
| L17 | The signer gets 8 requests at one time whose limit is not over, for all analyses together, and none for a page after the recorder sees its first failure, also when the signer throws | `signed` | 32 facts of two analyses. A signer that hangs, one that throws, and one that rejects, each with 128 facts of two analyses, which then all wait with no gap |
| L18 | The session of a kept fact or of a refused row goes back to the pool, and the pool closes the one of an error that can pass | `insertOnce` | A kept fact, an error that can pass, and a refused row |
| L19 | The end of a session in use does not stop the process of the host, whatever pool the host gives | `listenToSessions` (`lib/storage.ts`), which `createPool` and `bootHarness` call | `boot.test.ts`: a plain pool with a session from before the boot, which the server ends in an act. `storage.test.ts`: a lost connection in a transaction and an idle one, and one listener on a session after each use. `recorder.test.ts`: the real session that the server ends |

**Access, copies, and concurrency:** no change. The recorder takes one session of the pool for each insert, as `pool.query` does.

One reason in the design of `prov-event-store` is not exact. `idle_in_transaction_session_timeout` is no other way for the numbering because it also ends the connection of a host that is slow. That reason is sufficient. The setting can go in the message that starts the transaction, thus it needs no message of its own.

## Risks / Trade-offs

- [A session that does not answer the extra statement and does not end] → the time limit of the pool for a query ends the wait, as for the insert.
- [A server that ends the session because of the content of one row, each time] → the caller waits until the harness stops. PostgreSQL does it for a message of more than 1 GB, and the recorder waited for it before this change too.
- [A pooler that keeps its client after the server refused its login with 42501, 55000, or 22023, or after the server ended its session during the insert with a code that the lists do not have] → the fact becomes a gap or an error record. These codes also belong to a refused row, thus nothing tells the two apart. PgBouncer does not do it.

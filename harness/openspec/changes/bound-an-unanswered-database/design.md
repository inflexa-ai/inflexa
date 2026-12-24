# Design

## Context

`pg` gives a statement no time limit, and it opens a socket with no keepalive. Three different faults give a statement no answer:

| Fault | What ends the wait |
| --- | --- |
| The peer is gone, and the statement was delivered | keepalive |
| The peer is gone, and the statement was not delivered | the retransmission limit of the kernel (about 15 minutes on Linux), or a limit of the client |
| The machine answers, and the process of the server does not | only a limit of the client |

## Decisions

**Keepalive with a first probe after 10 s.** `keepAlive: true` alone uses the delay of the kernel, which is two hours. The listener for the signals sends no statement while it waits, thus keepalive is the only thing that can tell it that its peer is gone.

**`query_timeout` of the driver, 5 minutes.** It is an option that `pg` has. The value must be longer than each correct statement outside a migration, because the client cannot tell a slow statement from one with no answer. The longest ones are the deletes of the purge of an analysis, which run for seconds. The value must also be shorter than the limit of the kernel, or it adds nothing. A host that wants a shorter limit for a read uses the limit of the database, which also stops the work.

**The migrations have no limit.** The migrator waits up to one hour for the lock of another replica, and an index over a large table is one statement. `initCortexState` gives the migrator a client whose statements carry the longest limit that a timer can hold. `pg` reads a limit of 0 as "use the limit of the pool", thus 0 does not switch it off. This is the behavior before this change, and keepalive now ends the wait of a migration whose peer is gone. A rollback and the unlock of the migrator are short, thus the limit of the pool applies to these two. The text of the statement decides it, and not an earlier failure, because a migration can recover from a failed statement and go on.

**A failed `ROLLBACK` destroys the connection.** After the limit, `pg` rejects the promise, but the statement still runs on the connection. The next caller of that connection waits behind it, and can be in the open transaction. When the statement ends and the `ROLLBACK` works, the connection is clean, and the pool keeps it. `pool.query` destroys such a connection already. `withTransaction` did not. A transaction with no answer thus ends after two limits: the one of its statement, and the one of the `ROLLBACK`.

**A lost connection must not end the process.** `pg` gives an `error` event for a lost connection, and an event with no listener ends the process. Keepalive finds more lost connections, thus `createPool` listens on the pool and on each client. The statement that waits fails by itself.

**One owner releases the connection of the listener for the signals.** The listener holds its connection from the checkout, and the one that takes it out of that place releases it: the error, the retry, or the close. A close destroys the connection, because a connection that still listens must not go to the next caller. It does not wait for a `LISTEN` that gets no answer.

**A lock for each document of the corpus.** A refresh that loses its connection loses its lock, and it goes on. Then another replica can refresh at the same time. The table of the chunks has no unique key, thus two replaces of one document could leave both sets. The transaction of a replace takes an advisory lock for its document first. It runs at READ COMMITTED, thus its DELETE sees the rows of the writer before it.

**One reader for the downloads of the corpus.** `downloadDocument` holds the two limits for FDA and ICH. The time limit is 120 s for the whole download, from the request to the last byte. A redirect fails the download, because it can leave the host of the catalog, and no document of the catalog redirects. The size limit counts the decoded bytes while they come, thus a large body never fills the memory. It is 20 MiB for a PDF and 5 MiB for each other body, and the same decision selects the parser. The largest document of the catalog has 1.6 MB.

## Alternatives

- A `statement_timeout` for the pool: the database applies it, thus it does not cover this fault.
- A limit as an option of `PoolConfig`: no host asked for it.

## Risks

- A statement of the app pool that runs for more than 5 minutes fails now. The server can complete it later, as after a lost connection. `isUncertainCommit` names that case for a `COMMIT`.

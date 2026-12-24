## Context

One pool serves the routes, the workflows, and the migrations. A `statement_timeout` on the pool hits a migration and a long write. The harness does not know which caller is a route.

## Decisions

1. **The handle sets the limit, not the pool.** The host gives the handle to its reads and the pool to all other work. A second pool is not necessary, thus the count of the connections stays, and the check of `max_connections` stays correct.
2. **One transaction for each statement.** `BEGIN READ ONLY` and `SET LOCAL statement_timeout` go to the server in one round trip, then the statement, then `COMMIT`. `SET LOCAL` ends with the transaction, thus no limit stays on the connection for its next user. A `SET` of the session would stay when the reset fails. Each statement gets its own connection from the pool, as with `pool.query`, thus parallel reads stay parallel.
3. **The handle refuses a write.** `READ ONLY` makes a wrong use visible in its first test. Without it, a write through the handle would work and get a time limit that nobody asked for. `connect` rejects, because a transaction of a caller would have no limit. The thread store asks for `connect`, and its reads do not use it.
4. **The error of the database goes to the caller as it is.** Its code is `57014`, and its text names the statement timeout. The read wraps it in `DbError` with the name of the read, thus a log shows what was slow. `DbError` gets no new member, because each host closes over that union.
5. **A connection that fails its rollback leaves the pool.** The next caller must not get a connection in an open transaction.

## Risks

- **Two more round trips for each read.** Measured with `SELECT 1`, 300 times, on a machine with other load: 0.6 ms with the pool, and 2.4 ms with the handle. A route sends a few reads, and most of them run in parallel, thus a request gets some milliseconds longer.
- **A server that gives no answer.** The database applies the limit, thus a lost network is not in it. The TCP limits of the host apply, as today.

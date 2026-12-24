## Context

`createReadPool` of the harness gives the handle: one `READ ONLY` transaction with `SET LOCAL statement_timeout` for each statement, over the same pool. The harness tests hold the timeout itself, and that the pool stays usable after it.

## Decisions

1. **30 s.** The wait for a connection has the same limit (`APP_POOL_ACQUIRE_TIMEOUT_MS`). The slowest measured read of a route is the search of 50,000 files, below 3 s in the worst case. Thus the limit stops only a defect.
2. **A field on the runtime handle, not a wrapper in the middleware.** Some routes read the handle without `requireRuntime`, because they answer before the boot too. One handle is made at the boot, thus each route has the same limit.
3. **Only a write keeps `pool`:** the retraction of a turn, the resolve of the conversation thread, which can write the thread, and the purge of an analysis. A read of the same route before the write takes `reads`. The event stream of a run holds no connection while the client listens: it reads the steps again and again, and each of these reads takes the limit. A read of the steps that fails is logged, and the next one runs.
4. **The answer stays `internal_error`.** A client can do nothing else with a timeout: a second request can take the same time. The log has the name of the read and the text of the database.
5. **Not in this change:** the reads inside the objects of the harness: the open approvals, the asks and the decisions of a run, the work list and its attention, the agent instances, the background calls, the stream of a thread and its cursor, the views of a report, and the memory view. They hold the pool of the harness, and the route gives them no handle.

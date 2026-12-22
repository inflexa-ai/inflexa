# Tasks

## 1. The mailbox
- [x] 1.1 `runtime/mailbox.ts`: the registration of an object with its queue, `call`, and `send`, with a test for each scenario of `durable-objects`
- [x] 1.2 The lint rule against an object outside its mailbox, and a proof that it fails on a direct call

## 2. The lease table
- [x] 2.1 The migration: `lease_id`, `sandbox_id`, each row `released`, and the drops
- [x] 2.2 The queries of `state/sandbox-leases.ts`: one row for each lease, the name of a machine before its spawn, the leases of the sweep, and the end of a row
- [x] 2.3 The purge of an analysis: the prefix of the methods, and the release of the rows

## 3. The lease object
- [x] 3.1 The object with `start`, `release`, and `tick`
- [x] 3.2 The waits of the consumer, the mirror of a pause, and `exec` over a binding
- [x] 3.3 The sweep in place of the tick loop and the three passes of the reconciler
- [x] 3.4 `hasLiveSandbox` on the module and on the core runtime
- [x] 3.5 The deletes: the lease workflow, its loop, its messages and events, the generations, the wake of the next lease, `tickSeconds`, and the metric

## 4. Proof
- [x] 4.1 A crash in each method, and the method continues
- [x] 4.2 Each scenario of `sandbox-leases` that changed has a test
- [x] 4.3 The CLI typechecks and passes with the linked harness
- [x] 4.4 `CONTEXT.md` and `CLAUDE.md` name the object, with the table of the three shapes
- [x] 4.5 The count of the lines of product code that went and that came

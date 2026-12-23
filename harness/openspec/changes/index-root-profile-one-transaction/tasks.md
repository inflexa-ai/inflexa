# Tasks

## 1. The launcher
- [x] 1.1 `launchWith` commits with no start for a `null` input, and takes the queue and the priority
- [ ] 1.2 `launch` goes, after `remove-analysis-profile`

## 2. The state
- [ ] 2.1 The queries of the start and of the end over a locked row
- [ ] 2.2 A read gives `failed` for a `running` row whose workflow ended, and the write of the facts uses the same test
- [ ] 2.3 The claims, the reconcile with its grace, and the columns `ended_by` and `end_requested` go, with the migration and its replay test

## 3. The profile
- [ ] 3.1 The start in one transaction, with the uncertain commit
- [ ] 3.2 The end in one step and one transaction, with the next attempt
- [ ] 3.3 The queue with its limit and its priority
- [ ] 3.4 The removal in one transaction, and the revoke of the run session at a removal and at the takeover of a dead attempt

## 4. The hosts
- [ ] 4.1 The runtime and the CLI lose the reconcile

## 5. Proof
- [ ] 5.1 8 triggers at the same time, a trigger at the time of the end, a SIGKILL after the commit of the start, a crash after the commit of the end, a dead workflow (DBOS gives it up, the read gives `failed`, a trigger starts it again, in the harness and in the pass of the CLI), a read at the time of the end, a commit with no answer for an absent row, a removal at the time of an end, the limit and the priority
- [ ] 5.2 `CONTEXT.md` names the start and the queue

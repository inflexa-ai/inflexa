# Design

## Decisions

- **The session of the end comes from the workflow of the retry.** The input of the end holds the id of the retry that enqueued it, and the input of the workflow of that retry holds the run session. A later retry of the same run changes nothing for the end. Thus no live credential goes into a durable state, and a recovery finds the session again.
- **The end drops the run frame of that session.** The frame names the retry, and a host can take the run of an act from it.
- **The cancel of a retry does the two acts of the host first.** Then it revokes the authorization that the workflow of the end uses. It does the acts whatever the status of that workflow is, because a complete end can have a refused act, and a host accepts each act again. It first cancels the workflows of the earlier run and ends its leases, thus no work goes on after the close. When that cancel fails, the cancel of the retry rejects, and nothing changed.
- **The resume revokes and does not lock first.** The lock of the run would stay for a call to the host, and each other writer of the run waits at most 10 s.
- **A lost transaction of the resume suspends nothing.** Its commit can be on the server, or a second resume of the same person can win. The run then works under the renewed credential.
- **The resume revokes only for the status `canceled`.** The body of a run with a different terminal status still works under the credential, and revokes it at its end.

## Risks

- The log of the workflow of the end can name acts that the cancel of the retry already did.
- When the host refuses the two acts to the cancel too, the log names it, as after a cancel.

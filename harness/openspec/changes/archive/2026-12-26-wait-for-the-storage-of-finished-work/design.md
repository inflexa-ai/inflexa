## Context

The two reads run in a durable step with 3 attempts in about 4 seconds. Then the body of the run fails.

## Decisions

**The read uses `readWhenHostAnswers`.** It is the wait of the recorded steps that read the host. It tries again after 5 seconds in the first minute, and then with a growing delay up to 60 seconds, with no end. A wait of about 1 minute shows as `retrying`, and a person can hold it or stop it (`work-pause`). It adds no operation to the workflow.

**The host decides that a failed read is an outage.** The host gives `HostOutage` as the cause of the file error for a failure that time repairs, for example a timeout, a lost connection, or a status of 500 or more. The `work-pause` capability has this contract already. The type of a file error does not decide: `read_failed` and `fetch_failed` each hold failures that time repairs and failures that it does not, for example a path outside its folder or a refused request. Such a failure does not wait without an end, and the log names its reason.

**A failed fetch with no mark gets a longer series of retries.** A host cannot always decide: a name that DNS does not find can be a short failure of the cluster or a wrong setting. Thus a `fetch_failed` gets 12 attempts in about 3.5 minutes. Each other failure keeps the 3 attempts of before. An unmarked refusal of the storage is a `fetch_failed` too, thus it also ends after the 3.5 minutes.

**The read of the synthesis record does not change.** The record exists then, and the run completes with a warning.

## Risks / Trade-offs

- [A host that does not mark an outage of its storage] → The read fails after about 3.5 minutes. The host must mark a longer outage.
- [A storage that never answers keeps the run open] → It is the rule of each other outage, and a person can stop the run.
- [The run agent reads the summaries again for its submit] → The tool call gives the error to the agent, which can submit again. The end of the steps waited for the same storage before it.

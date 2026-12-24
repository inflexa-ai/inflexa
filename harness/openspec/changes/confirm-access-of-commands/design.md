## Context

`SandboxClient.exec` has no session, and `pollExec` looks only for a cancel. The lease has the session of its consumer. A tool call is one durable step, thus an exec runs inside a step and can record no pause.

The output of a command leaves the harness in two ways only. The events go through `emit` into the stream of the run. The result goes back to the tool, and from there into the step cache, the model, and the provenance of the step. The two pass through `pollExec`.

## Decisions

**1. One gate, asked by the lease.** `confirmAccess(session)` gives `ResultAsync<void, GateFailure>`. The lease asks it, because the lease has the session. `pollExec` gets an `ExecAccess` object with three members: the time of the last confirmation, `check` (ask one time), and `wait` (wait for the end of an outage). `pollExec` knows no hook and no pause.

**2. A confirmation is good for 30 s.** The lease asks before it looks for the machine. When the wait for a machine took longer, it asks again before the submit. The poll loop asks when the last confirmation is 30 s old, and it cuts its pause between two polls to that time. It asks before it gives the events of the poll. Thus no event and no result goes out on an older confirmation.

**3. An outage holds the output, and not the command.** The harness cannot suspend a process, and a stop loses hours of work for a short outage. Thus the poll loop goes on, and keeps the events in memory. When the command ends first, `wait` waits for the host, and then the events and the result go out in their order. Each end is held: a result, a dead machine, a passed deadline, and a refused exec token. A cancel is not held, because it ends the work.

**4. The wait uses the wait in place of the pause.** `readWhenHostAnswers` waits inside a step, shows the wait in the list of the work after about 1 minute, and lets a person hold, resume, and stop it. Thus the binding of a lease carries the pause of its work. While the command runs, the loop asks each 30 s. After its end, the delays are those of the wait in place, at most 1 minute.

**5. The first answer decides.** After an outage, a refusal of each kind drops the held output, a refused credential too. A wait for a new credential and then a release of the output would give output that the host refused.

**6. A refusal removes the machine.** sandbox-server has no kill route. The lease clears its machine and removes it, as it does for a lost one, and the next exec of the lease gets a new machine. A refusal before the submit does this too: after a restart of the host process, the command of the earlier attempt can still run. The files that the command wrote stay on the disk of the step, with no record. The harness cannot hold them, because the machine writes them.

**7. A refusal is no result of a tool.** The model must not read it and go on. `credential` throws `CredentialRefused`, thus the work pauses with the cause `credential`. Each other refusal throws the new `AccessRefused`. With `suspend` it carries the reason, and the work pauses with the cause `host`. With no flag the work fails. The name of the error decides, because a replay gives a recorded error back as a plain `Error`. After a pause, the call has the result "not run", as each call has that met a failure of the host.

**8. The held events have a cap.** The loop holds the last 10,000 events. It drops the oldest and logs one warning, as the ring of the sandbox does. The terminal result is the outcome, and the tree of the step comes from the disk at its end.

**9. The cause of an error counts.** `hostFailureOf` walks the causes of an error, as `findProviderError` does. A replay loses the cause of a `ResultError` and keeps its value, thus the walk reads the value too. A script records each failure of the host, and not only an outage. A direct call of the same tool pauses the work already.

## Risks

- A call that runs beside the command in the same reply of the model, for example `write_file`, is not held. It started on the confirmation of its model request.
- A pause of a sibling step can suspend the credential of the run. Then the host refuses the command of each other step, and the command ends. Without the gate, it ended after its next model request.

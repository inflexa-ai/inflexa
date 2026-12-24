## Context

`SandboxClient.exec` has no session, and `pollExec` looks only for a cancel. The lease has the session of its consumer. A tool call is one durable step, thus an exec runs inside a step and can record no pause.

The output of a command leaves the harness in two ways only. The events go through `emit` into the stream of the run. The result goes back to the tool, and from there into the step cache, the model, and the provenance of the step. The two pass through `pollExec`.

## Decisions

**1. One gate, asked by the lease.** `confirmAccess(session)` gives `ResultAsync<void, GateFailure>`. The lease asks it, because the lease has the session. `pollExec` gets an `ExecAccess` object with three members: the time of the last confirmation, `check` (ask one time), and `wait` (wait for the end of an outage). `pollExec` knows no hook and no pause.

**2. A confirmation is good for 30 s.** The lease asks before it looks for the machine. When the wait for a machine took longer, it asks again before the submit. The poll loop asks when the last confirmation is 30 s old, and it cuts its pause between two polls to that time. It asks before it gives the events of the poll. Thus no event and no result goes out on an older confirmation.

**3. An outage holds the output, and not the command.** The harness cannot suspend a process, and a stop loses hours of work for a short outage. Thus the poll loop goes on, and keeps the events in memory. When the command ends first, `wait` waits for the host, and then the events and the result go out in their order. Each end is held: a result, a dead machine, a passed deadline, and a refused exec token. A cancel is not held, because it ends the work.

**4. The wait uses the wait in place of the pause.** `readWhenHostAnswers` waits inside a step, shows the wait in the list of the work after about 1 minute, and lets a person hold, resume, and stop it. Thus the binding of a lease carries the pause of its work. While the command runs, the loop asks each 30 s. After its end, the delays are those of the wait in place, at most 1 minute.

**5. The first answer decides.** After an outage, a refusal of each kind drops the held output, a refused credential too. A wait for a new credential and then a release of the output would give output that the host refused.

**6. A refusal releases the lease.** sandbox-server has no kill route, thus the machine must go. A cancel ends the lease too. A clear of the machine alone is not sufficient: the row keeps the name of the machine, thus the sweep reads a machine whose teardown failed as current, and the refused command goes on. The sweep removes each machine of a released lease. After a resume, the agent acquires a sandbox again. The release repeats until it lands, because the owner of the lease can wait in a pause, and then no sweep ends the lease. Each other failure of an exec releases the lease too: after a lost answer to the submit, the command can run, and nothing asks the host for it. A refusal before the submit does the same: after a restart of the host process, the command of the earlier attempt can still run. The files that the command wrote stay on the disk of the step, with no record. The harness cannot hold them, because the machine writes them.

**7. A refusal is no result of a tool.** The model must not read it and go on. `credential` throws `CredentialRefused`, thus the work pauses with the cause `credential`. Each other refusal throws the new `AccessRefused`. With `suspend` it carries the reason, and the work pauses with the cause `host`. With no flag the work fails. The name of the error decides, because a replay gives a recorded error back as a plain `Error`. After a pause, the call has the result "not run", as each call has that met a failure of the host.

**8. The held events have a cap.** The loop holds the events of at most 16 Mi characters of poll answers, because the command decides the size of an event. It drops the oldest and logs one warning, as the ring of the sandbox does. The terminal result is the outcome, and the tree of the step comes from the disk at its end.

**9. The cause of an error counts.** `hostFailureOf` walks the causes of an error, as `findProviderError` does. A replay loses the cause of a `ResultError` and keeps its value, thus the walk reads the value too. A script records each failure of the host, and not only an outage. A direct call of the same tool pauses the work already.

## Risks

- The question comes after the poll that runs. Thus it can come up to 10 s late, when the machine does not answer. No event goes out in that time.
- sandbox-server writes the record of a command to the records directory of the lease, also during an outage. No tool and no client reads the directory, and the release deletes it.
- A profile has no person who resumes it. Thus a refusal with a flag fails it, as a refused model request does.

- A call that runs beside the command in the same reply of the model, for example `write_file`, is not held. It started on the confirmation of its model request.
- A pause of a sibling step can suspend the credential of the run. Then the host refuses the command of each other step, and the command ends. Without the gate, it ended after its next model request.

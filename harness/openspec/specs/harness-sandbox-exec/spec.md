# harness-sandbox-exec Specification

## Purpose

Define the sandbox exec layer of the harness: the `SandboxClient` interface and
the exec protocol that each sandbox caller uses. Each analysis step gets one
container of the base image, and the container runs R and Python. The harness
controls the container over HTTP. If the host process that runs the workflow
stops, a different process continues the work.

**One exec runs inside one DBOS step.** `SandboxClient.exec` runs the command
in the step `sandbox.exec`. The step submits `POST /exec`, and then it polls
`GET /exec/{execId}?since={cursor}` until the result arrives. The exec id is
`${workflowId}:${stepId}`, from the step that runs the exec. Thus a caller mints
no exec id, and one step holds one exec.

**A recovered step attaches to the exec that ran.** A completed step replays
from the step cache, and it sends no request. A step that did not complete runs
again on recovery. It submits the same exec id, and sandbox-server gives the
existing record. Thus the command does not run a second time. sandbox-server
keeps each record for the life of its process.

**The host polls, and the sandbox initiates nothing.** The step gives the
events of the exec to the run-event stream from inside the step. A recovered
step gives the events again, thus each consumer must accept a repeated event.
The step reads the cancel state of its workflow. After failed polls, it probes
the liveness of the machine, and a dead machine ends the exec with a synthetic
failure. No callback and no watchdog exist.

**An exec token and confinement control the exec endpoints.** Each machine
gets its own exec token, and each submit and each poll carries it. A sandbox
has no egress. On Docker, the exec port is published on `127.0.0.1` only, and
the entrypoint installs an egress-deny firewall. On K8s, a NetworkPolicy admits
only Cortex to the exec port, and it denies each egress of the sandbox.

**The spawn is checkpoint-idempotent, and a reaper is the only orphan
cleanup.** If the process stops between the spawn and the checkpoint of one
step, the machine leaks. Thus the spawn has two steps: `sandbox.mint`
checkpoints the `{ sandboxId }` before a machine exists, and `sandbox.create`
spawns or adopts the machine under that name. A canceled workflow cannot run
its own teardown step. Thus a separate scheduled `registerSandboxReaper`
removes each managed machine whose owner workflow is terminal or missing, and
it reconciles the step row.

## Requirements

### Requirement: SandboxClient exposes the backend-selected operations

The harness MUST expose a `SandboxClient` type with exactly these
operations: `createSandbox(session, spec, identity) → ResultAsync<SandboxRef, SandboxError>`,
`exec(ref, request, emit, deadline) → ExecResult`, `isAlive(ref) → SandboxLiveness`,
`isAliveById(sandboxId) → SandboxLiveness`, `teardown(ref) → void`,
`teardownById(sandboxId) → void`, `waitUntilGone(sandboxId) → void`, and `listManagedSandboxes() → ManagedSandbox[]`.
A `createSandboxClient()` factory MUST select the Docker (dev) or K8s (prod)
implementation from the `SANDBOX_BACKEND` value. The client MUST be injected at
the composition root as a construction-time dependency. A caller MUST NOT import
a backend implementation directly, and the client type MUST NOT leak a
backend-specific type.

Only the sandbox module calls the client (see the sandbox-leases spec). A consumer of a sandbox
MUST NOT call the client. It holds a lease, and the module calls the client for it.

`createSandbox` MUST take the `SpawnSession` of the work, a `RunSession` whose
`runFrame.stepId` is present. Thus a spawn without a session does not compile. The client MUST
read the analysis id from `session.scope.analysisId`, the run id from `session.runFrame.runId`,
and the step id from `session.runFrame.stepId`.

`SandboxSpec` holds the other fields of the
spawn: `leaseId`, `image`, `extraEnv`, `resources`, `readOnly`, and `writableTail`.
`leaseId` is the id of the lease that starts the machine.
`SandboxSpec` carries no label, because the client gets the host labels from its
label hook (see the sandbox-labels spec). `SandboxSpec` carries no exec id.

`createSandbox` MUST give each `SandboxError` as an `err` value, and it MUST NOT throw it. Thus
the caller reads a refusal that asks for a suspension with no `catch`. A caller that must fail
its DBOS step throws the error through `unwrapOrThrow`.

#### Scenario: A failed spawn is a value

- **GIVEN** a spawn that the backend refuses
- **WHEN** a caller runs `createSandbox(session, spec, identity)`
- **THEN** the result is an `err` that carries the `SandboxError` variant
- **AND** the client throws nothing

#### Scenario: Docker backend selected in dev

- **GIVEN** `SANDBOX_BACKEND=docker`
- **WHEN** `createSandboxClient()` is called
- **THEN** the returned client is the Docker implementation
- **AND** `createSandbox` launches a `sandbox-base` container with its exec port published to `127.0.0.1` only

#### Scenario: K8s backend selected in prod

- **GIVEN** `SANDBOX_BACKEND=k8s`
- **WHEN** `createSandboxClient()` is called
- **THEN** the returned client is the K8s implementation
- **AND** `createSandbox` makes a K8s Job whose pod runs `sandbox-base`

#### Scenario: Interface surface is the listed operations

- **WHEN** a consumer imports `SandboxClient`
- **THEN** the type exposes exactly `createSandbox`, `exec`, `isAlive`, `isAliveById`, `teardown`, `teardownById`, `waitUntilGone`, and `listManagedSandboxes`
- **AND** it does not leak a backend-specific type (Docker `Container`, K8s `Pod`)

#### Scenario: A spawn takes its ids from the session

- **GIVEN** a `SpawnSession` for the analysis `an-1`, the run `run-1`, and the step `step-a`
- **WHEN** a caller runs `createSandbox(session, spec, identity)`
- **THEN** the sandbox holds the work directory of the step `step-a` of `an-1` and `run-1` as its writable mount
- **AND** the sandbox records `spec.leaseId` as its lease

#### Scenario: A session with no step id does not compile

- **GIVEN** a `RunSession` whose `runFrame` has no `stepId`
- **WHEN** a caller gives that session to `createSandbox`
- **THEN** the typecheck fails

### Requirement: The step quota is published inside the sandbox

The Docker backend SHALL make the cpu quota of a step visible inside the
sandbox. It SHALL cover `/proc/cpuinfo` and `/sys/devices/system/cpu/online`
with a read-only bind mount of files that describe `floor(cpu)` cores
(minimum 1). The K8s backend SHALL NOT mount cpu files: the cluster runtime
(gVisor with `cpu-num-from-quota` and `systemd-cgroup`) derives the guest
core count and memory from the pod limits.

Both backends SHALL inject the shared thread-limit env (`thread-env.ts`): the
thread-pool variables at `1`, and the worker-count variables at `floor(cpu)`.
The rationale and the exact variable set are in the docker-sandbox-provider
spec ("The cpu quota is visible inside the container").

#### Scenario: A Docker step sees its quota

- **GIVEN** a step with the resources `{ cpu: 2 }` on the Docker backend
- **WHEN** the client makes the sandbox
- **THEN** a read-only file over `/sys/devices/system/cpu/online` describes 2 cores
- **AND** the env has `OMP_NUM_THREADS=1` and `BIOCPARALLEL_WORKER_NUMBER=2`

### Requirement: isAlive reports per-sandbox-machine liveness per backend

`isAlive(ref)` SHALL report the machine as dead only when the underlying sandbox
machine is observably dead, and SHALL additionally report whether the death was
a memory-limit kill when the backend exposes it. For K8s, "dead" means the pod
phase is `Failed`/`Succeeded` or the pod no longer exists (404); an OOM kill is
recognized from a container terminated state with reason `OOMKilled`. For
Docker, "dead" means the container is not `running` or no longer exists; an OOM
kill is recognized from `State.OOMKilled` on the same
inspect response already used for liveness. Transient API errors SHALL throw
rather than be reported as dead, so callers may retry. The check SHALL be
liveness, not readiness: a starting sandbox is alive.

#### Scenario: K8s missing pod is dead

- **GIVEN** a `ref` whose pod no longer exists in the cluster
- **WHEN** `isAlive(ref)` is called
- **THEN** the K8s API returns 404 and the machine SHALL be reported dead, with no OOM cause

#### Scenario: Docker stopped container is dead

- **GIVEN** a Docker sandbox whose container has exited
- **WHEN** `isAlive(ref)` is called
- **THEN** the machine SHALL be reported dead

#### Scenario: Docker missing container is dead

- **GIVEN** a `ref` whose container no longer exists (inspect returns 404)
- **WHEN** `isAlive(ref)` is called
- **THEN** the machine SHALL be reported dead, with no OOM cause — a removed container is observably dead, not a transient API failure

#### Scenario: Docker OOM-killed container reports the cause

- **GIVEN** a Docker sandbox whose container was killed for exceeding its memory limit (`State.OOMKilled: true`)
- **WHEN** `isAlive(ref)` is called
- **THEN** the machine SHALL be reported dead with the OOM-kill cause

#### Scenario: Transient API error throws

- **GIVEN** the K8s API returns 5xx for `GET pod`
- **WHEN** `isAlive(ref)` is called
- **THEN** it SHALL throw the API error and SHALL NOT silently report the machine dead

### Requirement: The host keeps each exec stream up to the maximum of the tool output store

The submit of each exec MUST carry `stdoutByteCap` and `stderrByteCap`, with the value `EXEC_STREAM_BYTE_CAP`. `runExec` attaches them to each request, and a caller of `exec` gives no budget.

`exec` of the client MUST cut each stream of the result at the same value with `capExecStreams`, inside the `sandbox.exec` step, before the step returns. The cut on receipt stays, because a server that is older than the budget returns each stream whole.

`EXEC_STREAM_BYTE_CAP` MUST be 1,048,576 bytes, the maximum of a kept text of the tool output store (refer to the harness-agent-loop capability). Thus the host gets each stream that the store can keep, and the loop decides what the model sees. An embedder can give a different value with `execStreamByteCap` of the client configuration.

Each caller of the client gets the same bound: the step agent and the data profile.

#### Scenario: A submit carries the budget

- **GIVEN** an exec request that carries no budget
- **WHEN** `exec` submits it
- **THEN** the body of `POST /exec` carries `stdoutByteCap` and `stderrByteCap` with the value 1,048,576

#### Scenario: A long stream from an older server is cut on receipt

- **GIVEN** a server that ignores the budget and returns a stdout of 2,097,152 bytes
- **WHEN** the `sandbox.exec` step of the client returns
- **THEN** the stdout holds 1,048,576 bytes, `stdoutTruncated` is true, and `stdoutTotalBytes` gives 2,097,152

#### Scenario: A stream under the budget reaches the host whole

- **GIVEN** a command that writes 300 KiB to stdout
- **WHEN** the result reaches the host
- **THEN** the stdout holds the 300 KiB, and `stdoutTruncated` is false

### Requirement: Each sandbox exec runs as one durable step

`SandboxClient.exec(ref, request, emit, deadline)` MUST run one command to its
terminal result inside one DBOS step named `sandbox.exec`. The `request` MUST
carry `command`, and it can carry `cwd`, `env`, and `timeoutSeconds`. It MUST
carry no exec id. `deadline` is an absolute unix-ms timestamp.

The exec id MUST be `${workflowId}:${stepId}`: the id of the workflow and the
DBOS function id of the step that runs the exec. A caller MUST NOT mint an exec
id. When a workflow body calls `exec`, the exec is its own step. A step can also
call `exec`, for example the step of a tool call of the agent loop. Then the
exec runs inside that step and takes the id of that step.

Thus one step MUST hold at most one exec. A second exec in the same step gets
the same id, and the sandbox gives it the record of the first exec. Outside a
workflow, `exec` MUST throw before it sends a request.

A step that completed MUST replay from the DBOS step cache. The replay gives the
cached `ExecResult`, and it sends no request to the sandbox. A step that did not
complete runs again on recovery. It MUST submit again with the same exec id. The
sandbox MUST give the existing record of that id, and it MUST start no second
command (see the sandbox-server spec).

The client MUST cut the stdout and the stderr of the result to the retention
budget before the step returns. Thus the step cache holds a bounded value.

#### Scenario: The exec id comes from the step

- **GIVEN** a workflow `wf-1` whose body calls `exec` as its step with the function id `4`
- **WHEN** the step submits the command
- **THEN** the submit carries `execId: "wf-1:4"`

#### Scenario: The exec of a tool call takes the id of the tool step

- **GIVEN** an `execute_command` call that the loop runs as the step `7` of the workflow `wf-1`
- **WHEN** the tool calls `exec`
- **THEN** the exec runs inside that step, and its exec id is `"wf-1:7"`

#### Scenario: A completed step replays with no request

- **GIVEN** a `sandbox.exec` step that completed on process A
- **WHEN** the workflow recovers on process B
- **THEN** the step gives the cached result, and process B sends no request to the sandbox

#### Scenario: A recovered step attaches to the existing exec

- **GIVEN** a host that stops while its `sandbox.exec` step polls a command that runs
- **WHEN** the step runs again on recovery
- **THEN** it submits the same exec id, and the sandbox starts no second command
- **AND** the poll gives the result of the first command

#### Scenario: An exec outside a workflow throws

- **WHEN** a caller calls `exec` with no active DBOS workflow
- **THEN** the call throws, and no request reaches the sandbox

### Requirement: The exec submits, then polls the cursor endpoint

The exec MUST `POST /exec` with
`{ command, execId, cwd?, env?, timeoutSeconds?, stdoutByteCap, stderrByteCap }`.
A `202` is the ack. Any other status MUST throw, and the step fails.

Then the exec MUST poll `GET /exec/{execId}?since={cursor}` from cursor 0. A
response is `{ status, events, cursor, truncated?, result? }`, and `status` is one
of `running`, `completed`, and `failed`. The exec MUST wait 1.5 s after each of
the first 40 polls, and 10 s after each later poll. A check of the access of the
work can make a wait shorter.

The exec MUST give each event whose sequence number is above its local cursor to
`emit`, in sequence order, while the access of the work is confirmed. It MUST wait for each `emit` before the next poll. The
exec MUST apply this filter itself, because a response can hold events at or
below the cursor. The exec MUST return `result` when a response holds it.

A gap between the local cursor and the next sequence number shows that the ring
of the sandbox dropped events. The exec MUST log the gap as a warning and
continue. The terminal result, not the event stream, is the outcome of the exec.

A failed poll MUST NOT fail the exec. A network error, a timeout, a non-200
status, and a `404` are each a failed poll. The exec MUST continue to poll until
the deadline. The exec MUST compare the time with the deadline after a poll.
Thus the exec always polls one time more before it throws `ExecTimeoutError`.

The returned `ExecResult` MUST carry an optional `provenance` frame that mirrors
the completion payload of sandbox-server: `{ disabled, reads, writes, deletes }`,
and each entry is `{ path, layers }`. Each arm MUST have a default. Thus a result
with no frame parses, for example a synthetic failure.

#### Scenario: A poll gives the terminal result

- **GIVEN** an exec whose command completed
- **WHEN** the exec polls `GET /exec/{execId}?since={cursor}`
- **THEN** the response holds `result`, and the exec returns it

#### Scenario: Each new event reaches emit one time

- **GIVEN** an exec whose command makes events between two polls
- **WHEN** the exec polls with its last cursor
- **THEN** only the events above the cursor reach `emit`, and the cursor moves to the new high-water mark

#### Scenario: A repeated snapshot gives no event again

- **GIVEN** a response that holds events at or below the local cursor
- **WHEN** the exec reads it
- **THEN** only the events above the local cursor reach `emit`

#### Scenario: Events that the ring dropped give a warning

- **GIVEN** a response whose first sequence number leaves a gap above the local cursor
- **WHEN** the exec reads it
- **THEN** the exec logs a warning that names the lost range, and it continues

#### Scenario: A failed poll is not a failed exec

- **GIVEN** a poll that times out, that the sandbox refuses, or that gets a `404`
- **WHEN** the exec reads the outcome
- **THEN** the exec continues to poll until the deadline, and the step does not fail

#### Scenario: The deadline check polls one time more

- **GIVEN** an exec whose deadline is past
- **WHEN** the exec sees the deadline
- **THEN** it polled one time after the deadline, and it returns the result of that poll when the poll holds one
- **AND** it throws `ExecTimeoutError` only when that poll holds no result

#### Scenario: The cadence slows for a long exec

- **GIVEN** an exec that still runs after 40 polls
- **WHEN** the exec waits for the next poll
- **THEN** it waits 10 s

#### Scenario: A refused submit fails the step

- **WHEN** `POST /exec` gets a status that is not `202`
- **THEN** the exec throws, and the `sandbox.exec` step fails

#### Scenario: A result with no provenance frame parses

- **WHEN** a terminal result holds no `provenance`
- **THEN** the exec returns the result with no throw, and the `provenance` is absent or has empty arms

### Requirement: The exec stops when its workflow is canceled

A DBOS step does not see a cancel of its workflow. Thus the exec MUST read the
status of its workflow during the poll loop, at most one time in each 10 s. When
the status is `CANCELLED`, the exec MUST throw `DBOSWorkflowCancelledError`. The
command in the sandbox continues until the lease of the consumer ends, because
sandbox-server has no kill route. The lease ends when the sweep finds
its owner terminal (see the sandbox-leases spec).

#### Scenario: A cancel stops the poll loop

- **GIVEN** an exec that polls a command that runs
- **WHEN** its workflow is canceled
- **THEN** the next status read finds `CANCELLED`, and the exec throws `DBOSWorkflowCancelledError`
- **AND** the exec sends no more polls

#### Scenario: The lease removes the machine of a canceled exec

- **GIVEN** an exec whose workflow was canceled while its command runs
- **WHEN** the sweep finds the owner terminal
- **THEN** the lease removes the machine, and the command stops with it

### Requirement: Sustained unavailability escalates to a liveness probe

The exec MUST count the consecutive `unavailable` polls. An `ok` poll resets the
count. When the count gets to the escalation threshold, the exec MUST run one
liveness probe inside its step: the backend inspect `SandboxClient.isAlive(ref)`.
The threshold is a module constant. The probe MUST give one of three verdicts,
and it MUST NOT throw:

- **dead**: the machine is observably dead. The exec MUST return a
  synthetic-failure `ExecResult` with no wait for the deadline. The reason MUST
  be `"sandbox-oom-killed"` when the backend gives the memory limit as the cause
  of the death, `"sandbox-disk-full"` when the backend gives the disk limit of the
  machine as the cause, and `"sandbox-dead"` for each other cause.
- **alive**: the machine runs, for example with a slow exec or a non-200 answer.
  The exec MUST reset the count and continue to poll, bounded by the deadline.
- **inconclusive**: the inspect threw, for example on a transient error of the
  backend API. The exec MUST reset the count and continue to poll. A failed
  probe is not a failed exec.

A poll outcome alone MUST NOT fail an exec. An `unavailable` poll cannot tell an
unreachable sandbox from an unknown exec id. Thus the backend inspect is the only
judge of a dead machine. When the exec has no `isAlive`, it MUST NOT escalate,
and only the deadline bounds it.

#### Scenario: A dead machine ends the exec fast

- **GIVEN** an exec whose machine stops during the command
- **WHEN** the threshold count of consecutive polls are `unavailable`, and the probe finds the machine dead
- **THEN** the exec returns a synthetic-failure `ExecResult` with the reason `"sandbox-dead"`, with no wait for the deadline

#### Scenario: A machine that ran out of memory gives the OOM reason

- **GIVEN** an exec whose machine the backend reports as OOM-killed
- **WHEN** the probe runs
- **THEN** the synthetic-failure result carries the reason `"sandbox-oom-killed"`

#### Scenario: A machine that passed its disk limit gives its own reason

- **GIVEN** an exec whose pod the kubelet evicted for the disk limit of the pod
- **WHEN** the probe runs
- **THEN** the synthetic-failure result carries the reason `"sandbox-disk-full"`
- **AND** an eviction for a full node carries the reason `"sandbox-dead"`

#### Scenario: A slow machine that is alive never fails the exec

- **GIVEN** an exec whose polls are `unavailable` past the threshold, and whose machine the probe finds alive
- **WHEN** the verdict arrives
- **THEN** the exec resets the count and continues to poll, and only the deadline bounds it

#### Scenario: An ok poll resets the count

- **GIVEN** a series of `unavailable` polls one short of the threshold
- **WHEN** the next poll is `ok`
- **THEN** no probe runs, and the count starts again from zero

#### Scenario: A transient probe error is inconclusive

- **GIVEN** a probe whose backend inspect throws a transient API error
- **WHEN** the probe runs
- **THEN** the probe does not throw, the exec does not fail, and the exec continues to poll with the count at zero

#### Scenario: No inspect, no escalation

- **GIVEN** an exec with no `isAlive`
- **WHEN** the polls are `unavailable` past the threshold
- **THEN** the exec continues to poll, and only the deadline bounds it

### Requirement: The exec gives its events at least once

The exec MUST call `emit` from inside its step. A step that runs again on
recovery polls from cursor 0. Thus it MUST give the events of its exec to `emit`
again, and a consumer of `emit` MUST tolerate a repeated event.

A write to a DBOS stream from inside a step is permitted, and it is
at-least-once. The write takes no function id of the workflow. Thus an event
write inside a step does not change the replay sequence of the body.

The sandbox-step body obeys this rule. It folds each file-tree delta into one
path set, and it writes the whole tree under one reconciling part id. Thus a
repeated delta adds no path two times.

After a recovery, the live tree holds only the deltas of the execs that ran in
the new process. The terminal tree of the step replaces the live tree at the end
of the step.

#### Scenario: A recovered step writes its events again

- **GIVEN** a `sandbox.exec` step that gave two file-tree events to `emit`, and then its host stopped
- **WHEN** the step runs again on recovery
- **THEN** the exec gives the two events to `emit` again
- **AND** each file-tree part that the body writes is a whole tree under the same reconciling id

### Requirement: An exec token opens the exec endpoints of one machine

The backend MUST mint an exec token for each machine: 32 random bytes from a
cryptographic source, as hex. A new machine generation gets a new token. The
backend MUST give the token to the machine in the env `SANDBOX_EXEC_TOKEN`,
after the extra env of the spec, and it MUST remove that key from the extra
env. On Docker the env is the container env, and on K8s it is the pod env.

The token MUST ride on the `SandboxRef` and on the persisted ref in the lease
row. Thus an exec that a recovery runs again after a restart of the host
reaches the same machine with the same token. A recovery that adopts a machine
MUST take the token from the env of that machine, because a new token does not
match its server.

The exec MUST send `Authorization: Bearer <token>` on each submit and on each
poll. A poll that the server refuses with 401 MUST end the exec with an error
that names the exec token. A persisted ref with no token is a machine from
before the token. Then the exec MUST NOT send a request, it MUST give the
synthetic failure `sandbox-no-exec-token`, and the lease MUST replace the
machine.

#### Scenario: Each request carries the token of the machine

- **GIVEN** a machine whose ref carries an exec token
- **WHEN** an exec submits a command and polls it
- **THEN** each request carries `Authorization: Bearer <token>`

#### Scenario: A machine from before the token is replaced

- **GIVEN** a lease row whose machine has no exec token
- **WHEN** an exec runs on the lease
- **THEN** the exec gives the synthetic failure `sandbox-no-exec-token`, no request leaves the host, and the next exec runs on a new machine

#### Scenario: A recovery adopts the machine with its token

- **GIVEN** a spawn step that runs again and adopts the running machine of the earlier attempt
- **WHEN** the backend makes the ref
- **THEN** the ref carries the token from the env of that machine

### Requirement: A sandbox has no egress

A sandbox MUST NOT start a network connection. The host connects to the
sandbox, and the sandbox answers on that connection. The exec token and
confinement keep a different peer away from the exec endpoints of a sandbox.

- On the Docker backend, the client MUST publish the exec port on `127.0.0.1`
  only. The entrypoint of the image MUST install the egress-deny firewall before
  the workload starts (see the docker-sandbox-provider spec and the
  sandbox-server spec).
- On the K8s backend, the deployment MUST apply a NetworkPolicy to the sandbox
  pods. The policy MUST admit ingress to the exec port from the Cortex pods
  only, and it MUST deny each egress of a sandbox pod. The harness sets no
  firewall flag on a K8s pod.

#### Scenario: A Docker sandbox cannot open a connection

- **GIVEN** a sandbox on the Docker backend
- **WHEN** the workload opens a new outbound connection
- **THEN** the firewall drops the connection
- **AND** the poll of the host still gets its answer

#### Scenario: Only Cortex reaches a K8s sandbox

- **GIVEN** a sandbox pod under the NetworkPolicy of the deployment
- **WHEN** a pod that is not a Cortex pod connects to the exec port
- **THEN** the policy refuses the connection

### Requirement: A scheduled sweep clears the unconsumed DBOS sends

The harness MUST register a `@DBOS.scheduled` sweep that runs about each 5
minutes. The sweep deletes the `dbos.notifications` rows whose target workflow
is terminal (`SUCCESS`, `ERROR`, or `CANCELLED`) and whose `consumed` is
`false`. A
`DBOS.send` to a workflow that ends before it reads the message stays forever
otherwise. The suspension notice of a child to a parent that failed already is
one example. The delete MUST be bounded for each run, and the sweep MUST log the
row count.

#### Scenario: Stale notifications cleared for terminal workflows

- **GIVEN** a `dbos.notifications` row with `consumed=false` whose workflow status is `SUCCESS`
- **WHEN** the sweep runs
- **THEN** the row is deleted

#### Scenario: Live-workflow notifications preserved

- **GIVEN** a `dbos.notifications` row with `consumed=false` whose workflow status is `PENDING`
- **WHEN** the sweep runs
- **THEN** the row is not deleted

### Requirement: teardown removes only the machine, and it is idempotent

`teardown(ref)` MUST run as a DBOS step that deletes the K8s Job (or stops and removes the Docker container). It MUST touch no row of the database. It MUST be idempotent: "already gone" is a successful teardown and MUST NOT throw.

#### Scenario: Teardown removes the machine

- **GIVEN** a K8s sandbox of a lease
- **WHEN** `teardown(ref)` is called
- **THEN** the Job is deleted, and no row of the database changes

#### Scenario: Teardown of a missing sandbox is a no-op success

- **GIVEN** a sandbox whose backing machine has already been deleted
- **WHEN** `teardown(ref)` is called
- **THEN** the call returns success without throwing

### Requirement: teardownById removes a machine by id alone

`teardownById(sandboxId)` MUST delete a machine by id alone. This is the path of the reconciler, which holds a `sandboxId` but no full `SandboxRef`. It MUST be idempotent. `isAliveById(sandboxId)` MUST answer liveness on the same id-only terms, with the semantics and the throw contract of `isAlive`, which MUST delegate to it.

#### Scenario: teardownById deletes by id

- **GIVEN** the reconciler that holds only a `sandboxId`
- **WHEN** `teardownById(sandboxId)` is called
- **THEN** the backend machine is deleted

#### Scenario: teardownById of a missing machine succeeds

- **GIVEN** a `sandboxId` whose machine is already gone
- **WHEN** `teardownById(sandboxId)` is called
- **THEN** the call returns success without throwing

### Requirement: The sandbox spawn is idempotent on a keyed identity

The lease MUST spawn each machine in a DBOS step, under a `SandboxIdentity` `{ sandboxId }` that comes from a key. The key is the workflow id of the `start` method that spawns the machine, and the name has the form `sbx-{run8}-{hash12}`. The step MUST write the name into the row of the lease before the spawn. It MUST wait for `/health` and record the `SandboxRef` `{ sandboxId, host, port, backend }` in the row. A rerun MUST adopt a machine that exists already. The machine gets no secret.

#### Scenario: The same key gives the same name

- **GIVEN** a `start` method of the lease `an-1:run-1-2`
- **WHEN** its spawn step runs two times
- **THEN** each run gives the same `sandboxId`, and no step mints a name before the spawn

#### Scenario: Recovery adopts an already-spawned machine

- **GIVEN** a process restart between the backend spawn and the checkpoint of the spawn step
- **WHEN** the spawn step runs again on recovery and the backend reports that the machine exists
- **THEN** it adopts that machine under the same name
- **AND** it does not make a second machine

#### Scenario: A new machine of the lease gets a new name

- **GIVEN** a lease whose machine went away
- **WHEN** a second `start` method spawns a machine
- **THEN** the new machine has a `sandboxId` that differs from the first

### Requirement: A record that a new machine lost gives a synthetic failure

A poll can give a result that carries the lost reason of sandbox-server. Then the exec MUST return a synthetic-failure `ExecResult` with the reason `"sandbox-replaced"` and no exit code. The exec MUST NOT submit the command again. A lost record shows that the machine of the lease changed while the command ran.

#### Scenario: A recovered exec meets a lost record

- **GIVEN** a command that ran when its machine went away, and a new machine of the same lease that marked its record lost
- **WHEN** the recovered exec submits the same exec id and polls
- **THEN** the exec returns a synthetic failure with the reason `"sandbox-replaced"`
- **AND** the command does not run again

### Requirement: The step file tree is nested

Each `data-step-file-tree` part MUST carry the tree of the step directory as nested nodes, for the live tree and the terminal tree. A node has a `name`, which is one path segment. A file node has `type: "file"` and an optional `size`. A directory node has `type: "directory"` and its `children`. Each level MUST be in code-point order of the name. The harness owns the sandbox, thus a consumer MUST NOT split a path.

#### Scenario: A stale file gives way to a directory

- **GIVEN** a live path set that holds `output` and `output/a.csv`
- **WHEN** the body emits the live file tree
- **THEN** `files` holds one directory `output` that holds the file `a.csv`

#### Scenario: The live tree nests the paths

- **GIVEN** a step whose execs wrote `scripts/run.R` and `output/figures/umap.png`
- **WHEN** the body emits the live file tree
- **THEN** `files` holds a directory `output` with a directory `figures` that holds the file `umap.png`, and a directory `scripts` that holds the file `run.R`

#### Scenario: The terminal tree carries the sizes

- **GIVEN** a step whose manifest holds `output/a.csv` with the size 30
- **WHEN** the body emits the terminal file tree
- **THEN** `files` holds a directory `output` that holds the file `a.csv` with `size: 30`

### Requirement: A teardown is a request, and a wait gives its end

`teardownById` and `teardown` MUST ask the backend to remove the machine, and they MUST give each failure of that request.
A machine that is gone already, and a machine that another removal ends, MUST count as a success. `waitUntilGone` MUST end
when the backend has no machine of the id. It MUST fail when the backend cannot answer, or when the machine does not end
within one minute.

#### Scenario: The container is gone already

- **GIVEN** a Docker engine that answers the removal with 404
- **WHEN** a caller tears the machine down and waits for its end
- **THEN** both calls succeed

#### Scenario: Another removal of the container runs

- **GIVEN** a Docker engine that answers the removal with 409, and a container that ends a little later
- **WHEN** a caller tears the machine down and waits for its end
- **THEN** the teardown succeeds, and the wait succeeds only after the container is gone

#### Scenario: The engine cannot remove the container

- **GIVEN** a Docker engine that answers the removal with 500
- **WHEN** a caller tears the machine down
- **THEN** the teardown fails

#### Scenario: A pod that does not end

- **GIVEN** a Kubernetes Job that stays for longer than one minute after its deletion
- **WHEN** a caller waits for its end
- **THEN** the wait fails

### Requirement: An exec with no confirmation of the host holds its output

An exec whose lease gives the access of its work MUST ask for a new confirmation when the last one is 30 s old. It MUST ask before it gives the events of the poll. While the host confirms, the exec gives its events and its result with no change.

When the answer is an outage, the command MUST go on to its own time limit, and the exec MUST continue to poll and to ask each 30 s. This is the one exception to the rule that work goes on only with a confirmation of at most 30 s. Until the host confirms, the exec MUST give no event to `emit`, and it MUST NOT return or throw the end of the command. This is true for a result, a synthetic failure, a passed deadline, and a refused exec token. Thus nothing of the command reaches the step cache, the model, the stream, or the provenance.

When the command ended and the outage continues, the exec MUST wait for the host. The first answer after the outage decides. After a confirmation, the exec MUST give each held event one time and in order, and then the end of the command. After a refusal, the exec MUST throw the refusal, and the held output is lost. A cancel MUST end the exec at once, with no output.

The exec MUST hold the events of at most 16 Mi characters of poll answers. It MUST drop the oldest ones past that size, and log one warning.

#### Scenario: The output goes out after the outage

- **GIVEN** a command that gives an event and ends during an outage of the host
- **WHEN** the host confirms the access
- **THEN** no event and no result went out before the confirmation
- **AND** after it, each event goes out one time, and then the result

#### Scenario: The host refuses after the outage

- **GIVEN** a command that gives an event and ends during an outage of the host
- **WHEN** the host refuses the access
- **THEN** no event and no result goes out, and the exec throws the refusal

#### Scenario: A short outage while the command runs

- **GIVEN** a command that runs for longer than an outage of the host
- **WHEN** the host confirms the access while the command runs
- **THEN** the held events go out, and the later events go out with no delay

#### Scenario: A command that dies or passes its deadline during an outage

- **GIVEN** an outage of the host, and a machine that dies or a command that passes the deadline
- **WHEN** the exec finds the end of the command
- **THEN** the exec gives that end only after the host confirms

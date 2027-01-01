## Purpose
Define the sandbox-server (Go) HTTP API that each sandbox container runs: the entrypoint, the exec protocol, and the static-file preview endpoint. The host submits a command, and then it polls for the events and the result of the command. sandbox-server sends no request to the host, and its endpoints carry no signature.

## Requirements

### Requirement: sandbox-server binary and container entrypoint

The sandbox-server binary MUST be a statically-linked Go binary at
`/usr/local/bin/sandbox-server`. It MUST run as the workload process of the
container. The entrypoint starts it directly, or the root egress-firewall
entrypoint execs it on Docker after the drop to the workload uid. It MUST listen
on port 8765, or on the port that `SANDBOX_SERVER_PORT` gives.

It MUST serve the health, exec (submit and result), and preview endpoints. It
MUST NOT serve a kill endpoint. It MUST send no request to the host.

The exec endpoints (`/exec` and `/exec/`) and the preview endpoint MUST refuse a
request with 401 when its `Authorization` header is not `Bearer` and the token
of `SANDBOX_EXEC_TOKEN`. The compare MUST run in constant time. `/health` MUST
stay open, because it tells only that the server runs and how many execs run.
The server MUST refuse to start with no token. A command has the user of the
server, thus the server MUST leave the token in no place that this user can
read. The server MUST start again without `SANDBOX_EXEC_TOKEN` in its env, and
it MUST forbid each other process to read its memory.

#### Scenario: A request with no token or a wrong token is refused

- **WHEN** a request to `/exec`, to `/exec/{execId}`, or to `/preview/` carries no token or a wrong token
- **THEN** the server answers 401, and it runs nothing

#### Scenario: A command does not see the token

- **WHEN** the server runs a command
- **THEN** the env of the command holds no `SANDBOX_EXEC_TOKEN`
- **AND** the command cannot read the token from the env, the files, or the memory of the server process

#### Scenario: Server starts as container entrypoint

- **WHEN** the sandbox container starts
- **THEN** the server listens on `0.0.0.0:8765` and logs the listening port

#### Scenario: Custom port via environment variable

- **WHEN** `SANDBOX_SERVER_PORT` is set to `9000`
- **THEN** the server listens on port 9000

#### Scenario: No kill endpoint is served

- **WHEN** a request goes to a `/exec/{id}/kill` path
- **THEN** the server has no handler that stops a running command

### Requirement: Static file preview endpoint

The sandbox-server SHALL expose a `GET /preview/{path}` endpoint that serves files from the directory specified by the `PREVIEW_ROOT` environment variable, with Content-Security-Policy headers. See `report-preview-serving` spec for full requirements.

#### Scenario: Preview endpoint registered on server mux
- **WHEN** the sandbox-server starts with `PREVIEW_ROOT` set
- **THEN** the `/preview/` path SHALL be registered on the HTTP mux, served behind the logging middleware and emitting Content-Security-Policy headers

#### Scenario: Preview endpoint not registered when unconfigured
- **WHEN** the sandbox-server starts without `PREVIEW_ROOT` set
- **THEN** requests to `/preview/` SHALL return HTTP 404 with `{"error": "preview not configured"}`

### Requirement: Submit-and-return exec semantics

The sandbox-server MUST accept `POST /exec` with a JSON body of
`{ command, execId, cwd?, env?, timeoutSeconds?, stdoutByteCap?, stderrByteCap? }`.
It MUST spawn the command in a background goroutine, and it MUST return HTTP 202
at once with `{ "execId": <execId>, "status": "running" }`. The HTTP response
body MUST NOT carry stdout, stderr, exit, or any streamed command output. The
request handler MUST return before the spawned command completes. The request
carries no signature.

The server MUST cap the request body that it buffers at a fixed, generous limit.
The limit is generous because the former write path of `write_file` sent whole
files base64-inflated inside the command array. The server MUST reject a larger
body with HTTP 413, and it MUST spawn nothing. Thus the cap bounds the memory
cost of each peer that can reach the port.

#### Scenario: Submit returns 202 before command exits

- **GIVEN** a sandbox-server that is up and reachable
- **WHEN** `POST /exec` is called with the body `{ "command": ["sleep", "10"], "execId": "wf1:4" }`
- **THEN** the server responds with HTTP 202 and the body `{ "execId": "wf1:4", "status": "running" }` within 1 second
- **AND** the response completes before the `sleep` command exits

#### Scenario: Missing execId is rejected

- **WHEN** `POST /exec` is called with the body `{ "command": ["echo", "hi"] }` (no `execId`)
- **THEN** the server responds with HTTP 400 and the body `{ "error": "execId required" }`
- **AND** no command spawns

#### Scenario: Submit body schema validation

- **WHEN** `POST /exec` is called with a malformed JSON body
- **THEN** the server responds with HTTP 400 and spawns no command

#### Scenario: Oversized submit is rejected

- **WHEN** `POST /exec` arrives with a body that is larger than the cap of the server
- **THEN** the server responds HTTP 413 and spawns no command

### Requirement: Bounded per-exec event ring buffer

The sandbox-server MUST keep the progress events of each exec in a bounded
in-memory ring, keyed by `execId`, beside the exec record. Each appended event
MUST get a per-exec sequence number that only increases, and that number is the
poll cursor. When the ring is full, the server MUST drop the oldest event and
record a `truncated` marker. Thus a poll response can show that earlier events
were dropped. The ring MUST have the same lifetime as the exec record, and it
MUST NOT persist across a restart.

#### Scenario: Events accumulate with increasing sequence numbers

- **GIVEN** an exec that emits three tree-change events
- **WHEN** the server appends them to the ring
- **THEN** each carries a sequence number above the one before it

#### Scenario: Ring overflow drops oldest and marks truncated

- **GIVEN** an exec that emits more events than the ring holds
- **WHEN** the ring overflows
- **THEN** the server drops the oldest events and sets the `truncated` marker for that exec

### Requirement: The terminal result keeps each stream within the byte budget of the submit

Each stream of the completion payload MUST hold at most the byte budget of the
submit, `stdoutByteCap` or `stderrByteCap`. Past the budget, the server MUST
count the bytes and drop them, and it keeps the start of the stream. The payload
MUST then carry the truncation flag of that stream (`stdoutTruncated` or
`stderrTruncated`) and the total bytes of the stream (`stdoutTotalBytes` or
`stderrTotalBytes`). A budget of 0, or no budget, keeps the whole stream. The
server MUST NOT end a kept stream with a part of a UTF-8 sequence.

#### Scenario: A stream past the budget keeps its start

- **GIVEN** a submit with `stdoutByteCap` 1,048,576, and a command that writes 3,145,728 bytes to stdout
- **WHEN** the command exits
- **THEN** the payload `stdout` holds the first 1,048,576 bytes, `stdoutTruncated` is true, and `stdoutTotalBytes` is 3,145,728

### Requirement: The exec-result endpoint serves incremental events by cursor

The sandbox-server MUST serve `GET /exec/{execId}?since={cursor}` with the JSON
body `{ status, events, cursor, truncated?, result? }`. `status` MUST be one of
`running`, `completed`, and `failed`. `events` MUST be the ring events whose
sequence number is above `since`, and an absent `since` reads as 0. `cursor` MUST
be the highest sequence number that the ring holds. `result` MUST be present only
when the exec is terminal, and it MUST be the exact completion payload of the
exec, with its provenance frame.

An unknown `execId` MUST give `404`. The request and the response MUST carry no
signature.

#### Scenario: An incremental fetch gives only the newer events

- **GIVEN** an exec whose ring holds the events up to sequence 5
- **WHEN** the host fetches `GET /exec/{execId}?since=3`
- **THEN** the response holds the events with the sequence numbers 4 and 5, and `cursor: 5`

#### Scenario: A terminal fetch holds the result

- **GIVEN** an exec that completed
- **WHEN** the host fetches the endpoint
- **THEN** the response holds `result` with the completion payload and the provenance frame

#### Scenario: The status is an enum

- **GIVEN** an exec whose command exited with code 1
- **WHEN** the host fetches the endpoint
- **THEN** `status` is `failed`, and `result.exitCode` is 1

#### Scenario: An unknown exec id is not found

- **WHEN** the host fetches `GET /exec/unknown?since=0`
- **THEN** the server gives `404`

### Requirement: On-change tree-diff events go to the ring

The background executor of the sandbox-server MUST diff the working tree: the
bind-mounted workspace under the `cwd` of the exec, or the configured workspace
root when the `cwd` is absent. The executor MUST append a JSON event to the ring
of the exec only when the tree changes. The executor MUST coalesce the events,
and it MUST NOT emit a heartbeat. An event payload MUST give the kind of the
change and its payload fields. An event payload MUST NOT hold a line of the
stdout or the stderr of the command.

#### Scenario: A file create appends one event

- **GIVEN** a command that runs inside the sandbox
- **WHEN** the command writes the new file `/artifacts/x.txt`
- **THEN** the sandbox-server appends exactly one event whose payload holds the new file path
- **AND** it appends no heartbeat when the tree does not change

#### Scenario: An unchanged tree gives no event

- **GIVEN** a command that runs, and a working tree that does not change for 60 seconds
- **WHEN** 60 seconds go by
- **THEN** the sandbox-server appends no event for the exec in that window

#### Scenario: Rapid changes are coalesced

- **GIVEN** a command that writes three files in the coalescing window
- **WHEN** the executor diffs the tree next
- **THEN** the sandbox-server appends at most one event, and that event holds the cumulative tree diff

### Requirement: The exec record holds the terminal result

When a spawned command exits, the sandbox-server MUST make the completion payload
`{ execId, exitCode, stdout, stderr, stdoutTruncated?, stderrTruncated?, stdoutTotalBytes?, stderrTotalBytes?, durationMs, provenance?, timedOut?, usage? }`. This
MUST occur on each exit: a success, a failure, a kill, and a timeout. The
sandbox-server MUST keep the payload in the record of the exec, and it MUST serve
the payload as `result` from the exec-result endpoint. The status of the record
MUST become `completed` for the exit code 0 and `failed` for each other exit. The
sandbox-server MUST send no request to the host.

#### Scenario: A successful exit gives a completed record

- **GIVEN** a command for `execId: "x1"` that exits with code 0
- **WHEN** the sandbox-server reaps the process
- **THEN** the record of `x1` is `completed`, and its result holds `exitCode: 0`, `stdout`, `stderr`, and `durationMs`

#### Scenario: A non-zero exit gives a failed record

- **GIVEN** a command for `execId: "x2"` that exits with code 1
- **WHEN** the sandbox-server reaps the process
- **THEN** the record of `x2` is `failed`, and its result holds `exitCode: 1` and the stderr

### Requirement: Root egress-firewall entrypoint for Docker

The sandbox image MUST give a root entrypoint that installs an egress-deny
firewall when the firewall flag is set, before the workload starts. Then it MUST
exec sandbox-server as the unprivileged workload uid. The Docker backend always
sets the flag. The entrypoint MUST do these steps:

1. Install `iptables` rules that permit loopback (`-o lo`) and established or
   related return traffic. Then set the `OUTPUT` policy to `DROP`.
2. Install the same rules with `ip6tables` when the container has an IPv6 stack,
   thus IPv6 is not a hole through the IPv4 firewall. A present IPv6 stack whose
   rules fail to install MUST stop the start.
3. Remove each capability that the container gave to the setup of the
   entrypoint. Clear the inheritable set and the bounding set before the exec of
   the workload. Thus sandbox-server cannot change or flush the rules, and it
   cannot get a privilege again.
4. Exec sandbox-server as the workload user. The entrypoint keeps no privilege.

The env selects the workload user:

- `SANDBOX_UID`, `SANDBOX_GID`, and `SANDBOX_GROUPS` name the host user and its
  supplementary groups. The entrypoint MUST give the `sandbox` entries of
  `/etc/passwd` and `/etc/group` the same ids. Then it MUST drop to them with
  the groups of the list. A uid of 0 MUST stay 1000.
- `SANDBOX_KEEP_GROUPS=1` MUST drop to uid 1000 and keep the groups that the
  engine gave the process. A kept group is gid 1000, or a host group with no
  mapping, which the kernel shows as the overflow gid. When the process has a
  different group, for example gid 0 of the container root, the engine did not
  keep the groups. Then the drop MUST clear the supplementary groups.
- With neither, the entrypoint MUST drop to uid 1000.

A malformed id MUST stop the start. A gid of 0 in `SANDBOX_GID` or in
`SANDBOX_GROUPS` MUST stop the start. The entrypoint MUST compare each id as a
number, thus `00` is 0. `/home/sandbox` MUST have the mode `1777`, thus each
workload user can write `$HOME`.

Under the firewall flag, sandbox-server MUST refuse to start when it holds
gid 0, as the primary gid or as a supplementary gid.

The write probe of the cache seed MUST run as the workload user, because root
in the container has no `CAP_DAC_OVERRIDE`. Thus a cache mount that the
workload user can write is used, and the seed does not copy the caches to
`/tmp`.

When the flag is unset, the entrypoint MUST exec sandbox-server directly and
MUST NOT touch `iptables`. A K8s pod gets no flag, because a NetworkPolicy of
the deployment confines it. `iptables` MUST be present in the image.

The sandbox-server MUST enforce the promise of the flag. A server that runs as
root with the flag set shows that the firewall-and-drop chain did not run, for
example because an image overrides `ENTRYPOINT`. Then the server MUST refuse to
start, and the container fails at its start.

#### Scenario: The firewall is installed, then the workload drops its privilege

- **GIVEN** the firewall flag is set, and the container gives the setup capabilities of the entrypoint (`NET_ADMIN` among them)
- **WHEN** the container starts
- **THEN** the `OUTPUT` policy is `DROP`, with loopback and established traffic permitted
- **AND** sandbox-server runs as the workload user, and it cannot flush the rules

#### Scenario: A new outbound connection is blocked, and the inbound poll works

- **GIVEN** the firewall is installed
- **WHEN** the host polls the published exec port, and the workload opens a new outbound connection
- **THEN** the inbound poll gets its answer on the established path, and the firewall drops the outbound connection

#### Scenario: An unset flag skips the firewall

- **GIVEN** the firewall flag is unset
- **WHEN** the container starts
- **THEN** the entrypoint execs sandbox-server directly and installs no `iptables` rule

#### Scenario: The flag with a drop that did not run refuses the start

- **GIVEN** the firewall flag is set, but the entrypoint chain did not run (the server starts as root)
- **WHEN** sandbox-server starts
- **THEN** it exits with a fatal confinement error, and it does not serve

#### Scenario: An IPv6 stack gets the same egress deny

- **GIVEN** the firewall flag is set, and the container has an IPv6 stack
- **WHEN** the container starts
- **THEN** the `ip6tables` `OUTPUT` policy is `DROP`, with loopback and established traffic permitted, the same as IPv4

### Requirement: The execId dedup survives a restart

The sandbox-server MUST keep a record of each `execId`, with the status `running`, `completed`, or `failed`, and with no TTL. A `POST /exec` for a known `execId` MUST spawn no second command, and it MUST return HTTP 202 with the status of the record. The server MUST write each record to `EXEC_RECORD_DIR` at the submit and at the end, through a temporary file and a rename. At start, it MUST read each record.

#### Scenario: Duplicate submit returns existing state without re-spawning

- **GIVEN** a previous `POST /exec` with `execId: "x1"` whose record is `running`
- **WHEN** a second `POST /exec` arrives with the same `execId: "x1"`
- **THEN** the server responds with HTTP 202 and the body `{ "execId": "x1", "status": "running" }`
- **AND** no second command process spawns for `x1`

#### Scenario: Duplicate submit after completion returns completed state

- **GIVEN** a previous `POST /exec` with `execId: "x2"` that completed
- **WHEN** a second `POST /exec` arrives with the same `execId: "x2"`, at any time later in the life of the process
- **THEN** the server responds with HTTP 202 and the status of the existing record
- **AND** no command spawns again, and a poll of `x2` gives the first result

#### Scenario: A completed record survives a restart

- **GIVEN** a sandbox-server that recorded `execId: "x3"` as completed in its record directory
- **WHEN** a new sandbox-server process starts on the same record directory
- **THEN** a `POST /exec` with `execId: "x3"` spawns no command
- **AND** a poll of `x3` gives the first result

#### Scenario: A reader never sees a part of a record

- **GIVEN** a process that stops while it writes the end of the record of `x6`
- **WHEN** a new sandbox-server process reads the directory
- **THEN** it reads the earlier whole record of `x6`, or a lost record for `x6`

### Requirement: The server does not start without a record directory

The sandbox-server MUST refuse to start when `EXEC_RECORD_DIR` is absent. The sandbox module mounts the directory of each lease into each machine of the lease.

#### Scenario: No record directory, no start

- **GIVEN** an environment with no `EXEC_RECORD_DIR`
- **WHEN** the sandbox-server starts
- **THEN** it exits with an error that names `EXEC_RECORD_DIR`, and it serves no request

### Requirement: A restart marks each running record lost

At start, the sandbox-server MUST change each `running` record into a `failed` record. The result of that record MUST carry `lost: { reason: "sandbox-replaced" }` and no exit code. The name of a record file is `base64url(execId).json`. A file that the server cannot read MUST become a lost record for the exec id of its name. A bad file MUST NOT stop the start.

#### Scenario: A running record becomes lost

- **GIVEN** a record directory that holds the record of `execId: "x4"` with the status `running`
- **WHEN** a new sandbox-server process starts on that directory
- **THEN** a poll of `x4` gives the status `failed` and a result with `lost: { reason: "sandbox-replaced" }`
- **AND** a `POST /exec` with `execId: "x4"` spawns no command

#### Scenario: An unreadable record becomes lost

- **GIVEN** a record directory that holds a file for `execId: "x5"` with bytes that do not parse
- **WHEN** a new sandbox-server process starts on that directory
- **THEN** the server starts, and a poll of `x5` gives a lost result

### Requirement: Each exec gets its own temporary directory

For each exec, the sandbox-server MUST make a new directory under `/tmp` before it spawns the command. It MUST give the directory to the command as `TMPDIR`. It MUST delete the directory when the command ends, on each exit. Thus no exec keeps state for a later exec outside the mounts.

#### Scenario: Two execs get two directories

- **WHEN** two execs run, one after the other
- **THEN** each command reads a different `TMPDIR`
- **AND** the directory of the first exec is gone when the second exec starts

#### Scenario: A failed command leaves no directory

- **GIVEN** a command that exits with code 1
- **WHEN** the sandbox-server reaps the process
- **THEN** the `TMPDIR` of the exec is gone

### Requirement: The health answer counts the running execs

`GET /health` MUST answer HTTP 200 with `{ status: "ok", runningExecs: n }`. `n` is the count of the records with the status `running`. The lease reads `n` before an idle removal, thus a command that runs keeps its machine.

#### Scenario: A running command shows in the count

- **GIVEN** one command that runs
- **WHEN** a client calls `GET /health`
- **THEN** the answer is HTTP 200 with `runningExecs: 1`

#### Scenario: An idle server counts zero

- **GIVEN** a sandbox-server with no command that runs
- **WHEN** a client calls `GET /health`
- **THEN** the answer is HTTP 200 with `runningExecs: 0`

### Requirement: The entrypoint trusts no command of a mounted environment

The entrypoint SHALL take each command that it runs, and the exec server that it starts, from the system directories of the image, for each value of `PATH`. The exec server and its commands SHALL get the `PATH` that the container got.

#### Scenario: An environment with its own packet filter

- **GIVEN** a mounted `/opt/env` whose `bin` holds programs with the names of the commands of the entrypoint and of the exec server
- **WHEN** the container starts with the egress firewall
- **THEN** none of these programs runs, and a command cannot open an outbound connection

#### Scenario: The PATH of a command

- **WHEN** a command prints its `PATH`
- **THEN** it is the `PATH` of the container

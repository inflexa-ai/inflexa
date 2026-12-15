# Spec Delta

## MODIFIED Requirements

### Requirement: A tracker gives the sub-agent activity of each root tool call

The harness MUST export `createSubAgentActivityTracker()`. The tracker reads the frames of one turn, of the root agent and of each sub-agent. The caller gives the time of receipt of each frame. The tracker MUST obey these rules:

- A `tool-started` frame of the root agent opens a root tool call. The root agent has the call path `[agent.id]`.
- The tracker identifies a tool call by its call id and by the call path of the loop that made the call.
- A frame of a sub-agent belongs to the call that the `invocationId` of its source names. That call was made by the loop whose call path is the call path of the frame without its last entry.
- If that call is a root tool call, the frame belongs to it. If that call is a sub-agent call that belongs to a root tool call, the frame belongs to the same root tool call.
- A frame of a sub-agent with no `invocationId`, or with an `invocationId` that names no call that the tracker knows, changes nothing.
- A `tool-started` frame of a sub-agent adds one entry to its root tool call. The entry holds the `agentId` and the `callPath` of the source, and the tool name as `tool`. It holds the detail of the frame as `label` when the frame has one, and the receipt time as `startedAt`.
- A `tool-finished` frame of a sub-agent sets the `outcome` of its entry. Its detail replaces the `label` when the frame has one. `endedAt` is `startedAt` plus `durationMs` when the frame has `durationMs`, and the receipt time when it does not.
- A `tool-finished` frame whose entry the tracker did not add changes nothing.
- Each other frame of a sub-agent changes nothing: text, iteration, finish, error, and each `data-*` part.
- One root tool call holds at most 200 entries, the first ones in start order. Each later `tool-started` of a sub-agent of that call adds 1 to `dropped` and adds no entry.
- The tracker still records a dropped call in its call map. Thus each call of a deeper sub-agent below a dropped call also adds 1 to `dropped`.
- `startedAt` and `endedAt` are ISO 8601 strings.

After each frame that changes the activity of a root tool call, the tracker MUST give a `data-subagent-activity` part frame with no source. The part holds `id`, `toolCallId` (the id of the root tool call), `entries`, and `dropped`. The `id` is the same for each part of one root tool call. Each other frame gives `null`.

The registry MUST mark `data-subagent-activity` as a conversation part that is not transient and that reconciles. Thus `applyChatFrame` puts the first part of a root tool call at the end of the message. Each later part replaces it in that position.

The tracker MUST NOT read a tool input, a tool output, or a text of a sub-agent. The `label` is the one-line detail that the loop normalized, redacted, and capped.

The module of the tracker MUST import only types from outside `src/contracts/`. Thus a browser can load it.

#### Scenario: A planner call shows its tool calls

- **GIVEN** a root `tool-started` with the call id `t1`, and a sub-agent source `{ agentId: "planner", callPath: ["conversation-agent", "planner"], invocationId: "t1" }`
- **WHEN** the tracker reads a `tool-started` and a `tool-finished` of the sub-agent for the call `s1`, and `applyChatFrame` applies each part that it gives
- **THEN** the message holds one `data-subagent-activity` part with `toolCallId` `t1`, one entry for `s1` with its outcome, and `dropped` 0

#### Scenario: A nested sub-agent belongs to the root tool call

- **GIVEN** a sub-agent of the root call `t1` that starts the call `s1`, and a deeper sub-agent whose source has the `invocationId` `s1`
- **WHEN** the deeper sub-agent starts a tool call
- **THEN** the tracker adds the entry to the part of `t1`

#### Scenario: Concurrent root calls keep separate lists

- **GIVEN** two root calls `t1` and `t2` that are open at the same time, each with its own sub-agent
- **WHEN** the two sub-agents start tool calls in an interleaved order
- **THEN** each part holds only the calls of the sub-agent of its own root call

#### Scenario: A frame with no invocation id changes nothing

- **GIVEN** a frame of a sub-agent whose source has no `invocationId`
- **WHEN** the tracker reads it
- **THEN** the tracker gives `null`, and no part holds an entry for it

#### Scenario: The cap counts the calls that it drops

- **GIVEN** a sub-agent of one root call that starts 201 tool calls
- **WHEN** the tracker reads them
- **THEN** the part holds the first 200 entries, and `dropped` is 1

#### Scenario: A deeper call below a dropped call is counted

- **GIVEN** a root call whose part holds 200 entries, and a dropped sub-agent call `s201` that runs a deeper sub-agent
- **WHEN** the deeper sub-agent starts a tool call
- **THEN** the part holds the same 200 entries, and `dropped` grows by 1

#### Scenario: The end time uses the measured duration

- **GIVEN** a sub-agent `tool-started` received at `2026-10-12T10:00:00.000Z`, and its `tool-finished` with `durationMs` 800 received later
- **WHEN** the tracker reads the two frames
- **THEN** the entry has `endedAt` `2026-10-12T10:00:00.800Z`

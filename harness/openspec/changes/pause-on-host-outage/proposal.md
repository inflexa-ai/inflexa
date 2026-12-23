## Why

A host can meet an outage of its own service: the billing read before a model call, a read of a catalog, or the token of an MCP server. Today the harness has no way to name it. The work fails, or the agent goes on without the tools of the server. An outage ends without a person, thus the work must wait and try again by itself, and it must not ask a person for a credential.

## What Changes

- A refusal of the request headers hook with `transient: true` gives a retryable `provider` error. The work pauses with the cause `outage`, and its timer sends the request again. Today the work fails.
- A new error `HostOutage`, beside `CredentialRefused`. A host throws it from a read of a catalog, from the `token()` of an MCP server, or from `ResolveProjectView`. A build and a tool call pause with the cause `outage`.
- The connect of an MCP server lets `HostOutage` pass, as it lets `CredentialRefused` pass. Thus the agent does not go on without the tools.
- A place that can record no pause (a replay, or the first reads of work that starts) waits for the end of the outage and tries again.
- The build of a sub-agent (the planner, the analogy agent) pauses as each other build does.
- A pause that starts at a tool call survives a restart of the host. Today the recovered work fails, because the recorded error has lost its class.
- One error record with the code `work_outage` for each outage that work waits for.

The timer does not change: it has no end.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `work-pause`: the cause `outage` covers an outage of the host, and a wait covers the places that record no pause.
- `host-hooks`: a transient refusal of the request headers hook is retryable.
- `harness-embedder-exports`: the front door exports `HostOutage`.

## Impact

- `src/catalog/sign-in.ts`, `src/providers/request-headers.ts`, `src/workflows/pause.ts`, `src/mcp/connections.ts`, `src/loop/`, `src/tools/script/run-script.ts`, and the four builds of an agent in a workflow.
- A host must throw `HostOutage`, and give `transient: true`, to get the wait. A host that does neither sees no change. No migration.

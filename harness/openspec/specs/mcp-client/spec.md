# mcp-client Specification

## Purpose
The MCP client lets each agent call the tools of the MCP servers that it attaches. The calls run in the harness process on the host, never in the sandbox.

## Requirements

### Requirement: MCP calls run in the harness process on the host

The harness MUST call each MCP server from its own process. A call MUST run as one durable step of the loop. The sandbox MUST NOT reach an MCP server. The harness MUST accept a Streamable HTTP server, and a `stdio` server unless the host refuses it. It MUST accept each MCP protocol version that the SDK supports.

#### Scenario: An executor calls an MCP tool

- **GIVEN** an executor that attaches the MCP server `lab-lims`
- **WHEN** the executor calls a tool of `lab-lims` during a step
- **THEN** the harness process sends the call, and the sandbox sends no request to the server

#### Scenario: A recovered step returns the recorded result

- **GIVEN** a step whose MCP call completed and was recorded
- **WHEN** the step replays after a crash
- **THEN** the replay returns the recorded result and sends no request to the server

### Requirement: Only an agent that attaches a server gets its tools

An agent MUST get the tools of an MCP server only when the server is in its resolved `mcp` attachments. An agent of each role can attach an MCP server.

#### Scenario: A server attached to the chat agent only

- **GIVEN** an MCP server that only `inflexa` attaches
- **WHEN** the tools of `analyst` are listed
- **THEN** no tool of that server is in the list

### Requirement: MCP tool names are unique and fit each provider

The name of an MCP tool MUST be `mcp__<server>__<tool>`. Each character outside `[a-zA-Z0-9_-]` MUST become `_`. A name longer than 64 characters MUST be cut and MUST end with a short hash of the full name. Two tools that give one name MUST each get a hash suffix.

#### Scenario: A dot in a tool name

- **WHEN** the server `github` gives the tool `repos.search`
- **THEN** the agent sees the tool `mcp__github__repos_search`

#### Scenario: A long name fits the limit

- **WHEN** a server gives a tool whose prefixed name has 90 characters
- **THEN** the agent sees a name of at most 64 characters that ends with a hash

### Requirement: An MCP tool schema fits each provider

The input schema of an MCP tool MUST NOT have `oneOf`, `anyOf` or `allOf` at the top level, because a provider refuses such a tool and then each request of the agent fails. The properties of the schema MUST stay. The MCP server checks the arguments of each call.

#### Scenario: A top-level oneOf

- **WHEN** a server gives a tool whose schema has the properties `family` and `capability` and a top-level `oneOf`
- **THEN** the agent sees the tool with the two properties and with no `oneOf`

### Requirement: Approval is a setting of the server

With `approval: "always"`, each call to a tool of the server MUST go through the tool-approval gate. With `approval: "never"`, no call MUST ask. The harness MUST NOT use the annotations of a server, for example `readOnlyHint`, to decide approval. The grant key of a call MUST name the URL of the server and the tool, not the name of the server.

#### Scenario: A server that needs approval

- **GIVEN** a server with `approval: "always"`
- **WHEN** an agent calls one of its tools
- **THEN** the call waits for the decision of the user before the request is sent

#### Scenario: An annotation does not skip approval

- **GIVEN** a server with `approval: "always"` whose tool says `readOnlyHint: true`
- **WHEN** an agent calls that tool
- **THEN** the call still goes through the approval gate

#### Scenario: Two servers with one name

- **GIVEN** an `always` answer for the tool `query` of a personal server `lims` at the URL `u1`
- **WHEN** the agent calls `query` of a server `lims` of the analysis at the URL `u2`
- **THEN** the call asks for approval

### Requirement: A server that asks approval needs an agent that a person answers

Only an agent of the role `chat` or `reporter` runs in a chat turn, where a person answers an approval. An agent of each other role MUST NOT get the tools of a server with `approval: "always"`. The catalog MUST give a gap for that attachment, and the agent MUST resolve without the server.

#### Scenario: An executor does not get a server that asks approval

- **GIVEN** a server with `approval: "always"` that an executor attaches
- **WHEN** the catalog resolves
- **THEN** the executor resolves without the server, and the catalog gives the gap `approval_needs_a_person`

### Requirement: An MCP tool is a direct tool unless the server is scriptable

An MCP tool MUST be a direct tool of the agent. With `scriptable: true`, the tool MUST also be a script tool of `run_script`. A server with `approval: "always"` MUST NOT be scriptable. Such a config MUST give a gap, and its tools MUST stay direct only.

#### Scenario: A scriptable server

- **GIVEN** a server with `scriptable: true` and `approval: "never"`
- **WHEN** an agent writes a script that calls a tool of the server
- **THEN** `run_script` runs the call

#### Scenario: A scriptable server that needs approval

- **WHEN** a server config has `scriptable: true` and `approval: "always"`
- **THEN** the resolution reports a gap, and `run_script` does not get the tools of the server

### Requirement: An MCP result becomes a tool output

The text blocks of a result MUST become the text of the tool output. `structuredContent` MUST become JSON. An image block or a resource block MUST become one line that names its type and its URI. A result with `isError: true` MUST become a tool error. The output cap of the loop MUST apply to each MCP output.

#### Scenario: A large result is cut

- **WHEN** an MCP tool returns a text larger than the output cap of the loop
- **THEN** the agent gets an excerpt, and `read_tool_output` reads the rest

#### Scenario: An error result

- **WHEN** an MCP tool returns `isError: true`
- **THEN** the agent gets a tool error with the text of the result

### Requirement: A server that does not answer removes only its tools

When the harness builds an agent and a server does not answer, the tools of that server MUST be absent. The harness MUST log a warning that names the server and the reason, with the last error output of a local server. The agent MUST run with its other tools.

#### Scenario: A stopped server

- **GIVEN** an executor that attaches two MCP servers, and one server does not start
- **WHEN** the step agent is built
- **THEN** the agent holds the tools of the other server, and the log names the server that did not start

### Requirement: A failed start reaches the agent and the host

The system prompt of the chat agent and of the reporter MUST name each attached server that did not start, with a reason. That reason MUST NOT hold the error output of the server. The runtime MUST give the last start failure of each server of an owner to the host, with the error output. A later start MUST clear it.

#### Scenario: The chat agent learns why a server is absent

- **GIVEN** a chat agent that attaches a local server whose process ends before it answers
- **WHEN** a turn starts
- **THEN** the system prompt names the server with a reason, and the host lists the failure for the server

#### Scenario: The error output stays out of the prompt

- **GIVEN** a local server that writes `token=abc` to its error output and ends
- **WHEN** a turn starts
- **THEN** the system prompt does not hold `token=abc`, and the failure that the host lists holds it

### Requirement: The host owns the MCP sign-in

The harness MUST take the auth of an HTTP server from its config: an `OAuthClientProvider`, or an `AuthProvider` that gives the current access token. With an `AuthProvider`, the SDK MUST NOT run a discovery, a registration, or a redirect. The harness MUST NOT store a token, and it MUST NOT start an interactive sign-in. If a call gets a refused token, the call MUST return a tool error that says that the server needs a new sign-in.

#### Scenario: An expired sign-in

- **GIVEN** an HTTP server whose refresh token is rejected
- **WHEN** an agent calls one of its tools
- **THEN** the agent gets a tool error that names the server and asks for a new sign-in

#### Scenario: A host token with no refresh in the harness

- **GIVEN** an `AuthProvider` whose `token()` reads the current access token from the host
- **WHEN** an agent calls a tool of the server
- **THEN** the request carries that token, and the harness holds no refresh token

### Requirement: A host supplies current HTTP headers

An HTTP configuration MAY supply `readHeaders` in place of static headers, with or without an auth provider. The host MUST keep the `readHeaders` function reference and the `auth` object reference stable across catalog reads for the same authorization, and replace `auth` on a new sign-in. The harness MUST await `readHeaders` before each HTTP request to the MCP endpoint and MUST NOT send those headers to OAuth discovery or token endpoints. The harness follows only same-origin redirects for an MCP endpoint, and rejects an HTTP to HTTPS redirect so the server is absent with a fixed reason that directs the user to configure the final HTTPS address. If the read rejects, the harness MUST send no request and MUST retire existing connections of that header source (except on `HostOutage`). `SignInRequired` MUST become a sign-in need, a `HostFailure` MUST pass through, and any other rejection MUST mark only that server absent with fixed text and keep the agent's other tools. The transport MUST own its protocol headers (`accept`, `content-type`, `last-event-id`, and `mcp-*`). An MCP session MUST use the same configured headers for its handshake and each later request. When the configured headers change, the harness MUST retire the source's prior connections and open a new connection.

#### Scenario: An agent holds a tool when a credential changes

- **GIVEN** a tool with a connection whose header source reads the current credentials
- **WHEN** the credential changes, and later the host rejects the read with `SignInRequired`
- **THEN** each request uses the current headers on a session matching those headers, prior connections of that source are retired, and no request goes to the server after `SignInRequired`

#### Scenario: A header changes between acquisition and the request

- **GIVEN** a header source that returns different headers when read at acquisition and before the HTTP request
- **WHEN** the harness starts the request
- **THEN** the harness rejects the request with a `HostOutage` and sends no request to the server

### Requirement: HTTP credential errors and server errors do not disclose values

For an HTTP server, the reason, tool result, and log of a failed request MUST carry only fixed harness text and at most the HTTP or protocol status code. Raw SDK error messages, response bodies, stacks, and causes MUST NOT appear in them. Logs MAY carry the error class name. A JSON-RPC `ProtocolError` from an answering server MUST return a non-retryable error with at most the numeric code and keep the connection open. On an `isError: true` tool result from an HTTP server, known configured header values and sent `authorization` values of at least 4 characters MUST be replaced with `[redacted]` longest-first; arbitrary server result content is owned by the server. An invalid configured header or token MUST leave only that server absent with the fixed reason `The MCP header configuration is invalid.` and keep the agent's other tools. A bare HTTP 401 on a header credential MUST leave the server absent with the fixed reason `the server refused the configured credential`, MUST NOT retry, and MUST NOT request a sign-in. OAuth servers keep sign-in handling for refused authorization and close the connection when sign-in is required.

#### Scenario: A server has an invalid header or token

- **GIVEN** an agent that attaches one HTTP server with an invalid header or token and one healthy HTTP server
- **WHEN** the agent is built
- **THEN** the invalid server is absent and named with the fixed reason, no credential value appears in logs, results, or the prompt, and the agent keeps the tools of the healthy server

#### Scenario: A header server answers HTTP 401

- **GIVEN** an HTTP server configured with headers or `readHeaders` that answers HTTP 401
- **WHEN** the agent connects or calls a tool
- **THEN** the server is absent or the call returns a non-retryable error with the fixed reason `the server refused the configured credential` and no sign-in need

#### Scenario: An HTTP server answers with an error body

- **GIVEN** an HTTP server that answers an error status with a body containing the request credential
- **WHEN** the agent connects or calls a tool
- **THEN** the reason, tool result, and log contain only the fixed harness text and the HTTP status code, and do not contain the credential

#### Scenario: An HTTP server answers with a JSON-RPC error or `isError` result

- **GIVEN** an HTTP server that answers `tools/call` with a `ProtocolError` or an `isError: true` result containing the configured credential
- **WHEN** the agent calls the tool
- **THEN** the `ProtocolError` returns a non-retryable error with only its numeric code and keeps the connection open, and the `isError: true` text replaces the configured credential with `[redacted]`

### Requirement: The harness keeps a bounded pool of connections for each owner

The harness MUST key each connection on the server configuration and the credential owner. The key of an HTTP connection MUST also include the identity of its auth provider and header source when present, and a hash of its configured headers. A person in two organizations is two owners. A connection of one owner MUST NOT serve the call of a different owner. After `close()`, the pool MUST refuse new acquisitions for each transport. The pool MUST evict the least recently used idle connection when it exceeds its size limit. The harness MUST close each connection at shutdown. The pool MUST give the last start failure of each server of one owner (`failuresOf(owner)`), and of each owner (`allFailures()`).

#### Scenario: A config change

- **GIVEN** a connected `stdio` server
- **WHEN** the catalog gives a different command for that server
- **THEN** a tool of the new config uses a new process, and a tool of the old config keeps its own connection until the pool closes it

#### Scenario: Two owners of one server URL

- **GIVEN** a personal server of `u1` and a personal server of `u2` at the same URL, each with its own provider
- **WHEN** the chat agents of `u1` and `u2` each call a tool of the server
- **THEN** each call goes through its own connection and its own provider

#### Scenario: One person in two organizations

- **GIVEN** a person in `org-1` and in `org-2`, and one server URL that each organization connects with its own token
- **WHEN** the chat agent of the person calls a tool of the server in an analysis of `org-1`, and then in an analysis of `org-2`
- **THEN** each call carries the token of the organization of its analysis, and a start failure in `org-1` is not in `failuresOf` of the person in `org-2`

#### Scenario: Two runs of one analysis have different authorization

- **GIVEN** the same analysis and MCP server with separate auth providers for each run
- **WHEN** the first run ends and the second run uses the server
- **THEN** the second run uses its own auth provider and connection

#### Scenario: A full pool

- **GIVEN** a full pool
- **WHEN** an agent uses a server with no connection
- **THEN** the harness closes the least recently used idle connection and opens the new one

### Requirement: A host can refuse stdio servers

`McpRuntimeOptions.stdio` MUST be required, with no default: `allow` or `refuse`. With `refuse`, a `stdio` server MUST resolve as a gap with the reason `stdio_refused`, and the harness MUST NOT start its process. With `allow`, the harness MUST accept a `stdio` server.

#### Scenario: A cloud host refuses a stdio server

- **GIVEN** a runtime that refuses `stdio` servers, and a catalog that gives the `stdio` server `local-db`
- **WHEN** an agent that attaches `local-db` is built
- **THEN** no process starts, the agent holds no tool of `local-db`, and the gaps name `local-db`

### Requirement: A server that needs a sign-in is absent for a person and pauses work with no person

A server that needs a sign-in MUST be unavailable with the reason `sign-in necessary`. For an agent of a role that a person answers, its tools MUST be absent, and the agent MUST learn the reason. For an agent with no person, the build MUST give a need. The work MUST then pause with the cause `sign-in`, the target `{ kind: "mcp", url }`, and the owner level.

#### Scenario: The chat agent and a server that needs a sign-in

- **GIVEN** a chat agent that attaches the HTTP server `lims`, and the host has no token for it
- **WHEN** a turn starts
- **THEN** the agent holds no tool of `lims`, and its system prompt says that `lims` needs a sign-in

#### Scenario: A step and a server that needs a sign-in

- **GIVEN** an executor that attaches the HTTP server `lims`, and the host has no token for it
- **WHEN** a step of a run builds the executor
- **THEN** the step pauses with the cause `sign-in`, the target `{ kind: "mcp", url }` of `lims`, and the owner `analysis`
- **AND** a resume after a sign-in builds the executor again

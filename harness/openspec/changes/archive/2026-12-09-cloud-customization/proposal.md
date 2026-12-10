# Proposal: customization for each owner, for the cloud and for Inflexa local

## Why

The harness takes one `AgentCatalog` for the whole process (`src/runtime/assemble.ts:177`), and no catalog method gets a session. Thus a host with many users cannot give each user and each project its own agents, skills, templates, MCP servers and credentials. The MCP connection cache keys on the server name only (`src/mcp/connections.ts:99-102,156`). Thus a call of one tenant can use the headers or the sign-in of a different tenant.

The settled contracts of the cloud customization (2026-12-08) add more rules. A thread is writable only by its owner. A run does not depend on its launcher. The chat agent can change its own setup. Each of these needs a harness change first. The CLI and Cortex then realize the new interfaces.

## What Changes

- **A catalog for each owner.** `CoreRuntimeDeps.catalog` becomes `catalogs: AgentCatalogs`, with `catalogs.for(owner, session)`. A fixed table selects the owner from the role: `chat` and `analogy` use the `user` owner (the thread owner), and each other role uses the `analysis` owner. Each build site passes the owner. **BREAKING** for each embedder.
- **Credentials of the owner.** `credential(name)` is a member of the catalog of the owner. The citation resolver reads its keys at call time, not at boot.
- **An MCP pool for many tenants.** The pool keys each connection on the server URL and the credential owner. The `latest` map goes away. The pool has a fixed size with LRU eviction. A host option refuses `stdio` servers. The stderr of a server never reaches a system prompt.
- **An MCP sign-in with no person.** The host can give an `AuthProvider` or an `OAuthClientProvider`. A server that needs a sign-in is absent for an agent that a person answers. For an agent with no person, it pauses the work. The `credential` cause names its target and its owner.
- **Templates of the analysis.** A `custom/<id>@<n>` reference resolves in the catalog of the analysis of the plan or the run. `pin` becomes optional.
- **A write interface.** The harness declares `CatalogEditor` over two targets, the personal library and the project. Each call takes the session. The host realizes it. `AgentCatalog.policy()` gives the org switch of self-customization.
- **A shared import pipeline.** The parse, the validation, the limits, and the conversion of agent files from Claude Code, Copilot and Gemini move from the CLI into the harness. The pipeline uses no Node built-in, and `@inflexa-ai/harness/contracts/customization-import` exports it for Lumen and Flamme.
- **Customization tools for the chat agent.** The tools write through `CatalogEditor`. A project change always asks for approval, and the ask shows the exact change as text. A personal change asks only to add an MCP server.
- **Connector metadata.** Each connector gets links and a list of capabilities. `@inflexa-ai/harness/contracts/connectors` exports the metadata with no tool code.
- **A clone tool.** The `github` slot stays a token slot, and a public repository needs no token. The new tool `clone_github_repo` copies a repository, or one directory of it, into `imports/github/<owner>/<repo>@<sha>/`. It asks for approval with the grant key `github-clone:<owner>/<repo>` and the scope `user`. A read under `imports/` is an `artifact`. A new session event records the clone.
- **The run snapshot.** A run keeps the resolved setup in its workflow input, and each step keeps its part. A recovery reads the skill and template versions of the snapshot. A project edit never changes a run in progress, but an org policy does. **BREAKING**: a recovery no longer takes a new connector or a new MCP server from the live catalog.
- **A turn only takes messages of the thread owner.** An open from a person who is not the owner of the thread is refused. **BREAKING** for a host that lets collaborators send into a thread.
- **The creator skills in each host.** `skill-creator` and `template-creator` become default skills of the chat agent `inflexa` in `BUILTIN_AGENT_INFO`. The CLI no longer adds them. Their text names no host, no draft, and no publish step.
- **A test render for the chat agent.** The new tool `render_template` renders a template directory of the workspace with sample slot values, through the new function `renderTemplateFiles`. Each host gets the tool with no host code. The CLI route `POST /api/v1/templates/render` uses the same function.
- **A template that is not shared.** `TemplateCatalog.get` can give `{ kind: "not_shared", name, owner }`. The launch then refuses with `template_not_shared`, and the person reads "This plan uses the template '<name>'. <owner> must give you access to it." **BREAKING** for a host that switches over each `LaunchPlanRunRefusal`.
- **A sign-in of the organization.** `CredentialOwnerLevel` gets the level `org`. A host names it for an MCP credential that only an admin of the organization signs in, and the pause tells the person that an admin must sign in.
- **The pins of a run reach the authorizer.** `AuthorizeRunInput` gets the optional `pinnedVersionIds`. The launch of a plan gives each skill and template version id of the run snapshot. A data profile gives none.
- **A reply at the output limit.** The loop continues a reply that stops with the finish reason `length` one time. A second stop at the limit ends the turn as `failed` with the code `output_limit`, and the person reads the reason.

## Capabilities

### New Capabilities

- `catalog-editor`: the write interface over the personal library and the project, the customization tools of the chat agent, and their approval rules.
- `customization-import`: the shared pipeline that parses and validates a skill directory, a template directory, or an agent file, and gives a draft with its gaps.
- `github-clone`: the clone of a GitHub repository into the analysis tree, its limits, its approval, and its output directory.

### Modified Capabilities

- `agent-catalog`: the catalog factory, the owner table, the credential of the owner, and the run snapshot in place of the live recovery.
- `mcp-client`: the pool key, the pool size, the `stdio` option, the reason without stderr, the sign-in with no person, and the grant key on the URL.
- `custom-templates`: the template catalog of the owner.
- `connectors`: the metadata, the contracts export, the settings that turn off one tool, and the credential of the owner.
- `harness-durable-runtime`: the shared citation resolver reads its keys at call time.
- `chat-turn`: only the owner of a thread opens a turn or queues a message on it.
- `explicit-input-classification`: a read under `imports/` is an `artifact`.
- `workspace-layout`: the `imports/` directory of the analysis tree.
- `harness-session-model`: the run authorizer gets the version ids of the run snapshot.
- `work-pause`: an MCP server that needs a sign-in pauses work with no person, with its target and its owner. The owner can be `org`.
- `provenance-seam`: the session event of a clone.
- `harness-embedder-exports`: the new catalog types on the root barrel, the template refusal, and the render of a template directory.
- `agent-skill-assignment`: the chat agent attaches the creator skills in each host.
- `plan-approval`: the launch refuses a template that the person cannot use.
- `harness-agent-loop`: the loop continues a reply at the output limit one time.
- `harness-providers`: a reply at the output limit gets one continuation.

## Impact

- Harness: `catalog/`, `mcp/`, `connectors/`, `citations/`, `runtime/assemble.ts`, `runtime/boot.ts`, each build site of an agent, `workflows/execute-analysis.ts`, `workflows/sandbox-step.ts`, `app/chat-turn-workflow.ts`, `provenance/`, and `contracts/`. A new harness release.
- prov-kernel: a new core event for the clone, as a direct edit of `SPEC.md` and the source. A new prov-kernel release.
- CLI: the local additions of the built-in agents go away, and the render route calls `renderTemplateFiles`. `AgentCatalogs` and `CatalogEditor` over files, the shared import pipeline, and the mapping of the clone event. The write commands of `run_inflexa` become blocked for the agent. GitHub stays on a token. The CLI specs get direct edits.
- Cortex, Nexus and Himmel realize the same interfaces in their own changes, after the harness release.

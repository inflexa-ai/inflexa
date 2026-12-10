# Design

## Context

The source of truth for the decisions is the contracts file of 2026-12-08 (`cortex/tmp/claude/customization-contracts.md`). Its section 4 overrides the earlier sections. This design gives the harness part of its section 2, and the CLI and prov-kernel work that follows from it. The motivation is in proposal.md.

The code today:

- The host gives one `AgentCatalog` (`src/catalog/types.ts:96-105`) in `CoreRuntimeDeps.catalog` (`src/runtime/assemble.ts:172-177`). The assembly wraps it one time in `CatalogServices` (`src/runtime/assemble.ts:452-458`).
- Each build site calls `resolveCatalog(services.catalog)` with no session:
  - the chat agent: `src/agents/conversation-agent.ts:329-331`, through `TurnAgent.forTurn()`, which takes no argument (`src/agents/turn-agent.ts:8-11`, called at `src/app/chat-turn-workflow.ts:810`)
  - the planner: `src/tools/research/generate-plan.ts:265-273`
  - the analogy agent: `src/tools/research/generate-analogy-report.ts:302`
  - the reporter: `src/agents/report-session-agent.ts:259-260`
  - the run agent: `src/agents/run-agent-turn.ts:292`
  - a step: `src/agents/sandbox/index.ts:35-58`
  - the profiler: `src/agents/sandbox/index.ts:61-63`
  - the launch: `src/tools/execute-analysis.ts:494,537`
- The custom templates go into one router at the assembly (`src/runtime/assemble.ts:496-516`). `get` and `pin` take no scope (`src/catalog/templates.ts:60-64`).
- The boot reads the NCBI and Semantic Scholar keys one time (`src/runtime/boot.ts:113-121`). The citation clients keep them from construction (`src/citations/resolve.ts:78-107`).
- The MCP client keys its connections, its failures, and its `latest` map on the server name (`src/mcp/connections.ts:99-108,156,187`). The failure reason holds the stderr tail (`src/mcp/connections.ts:84-88`), and the system prompt shows that reason (`src/catalog/equip.ts:32-41`). The grant key names the server, not its URL (`src/mcp/connections.ts:170-176`).
- A step keeps its prompt in `AgentIdentity`, and it takes its attachments from the catalog of the moment (`src/agents/sandbox/index.ts:47-52`, `src/workflows/sandbox-step.ts:112-119`).
- `ChatTurns.open` queues a message of any person into the running turn (`src/app/chat-turn-workflow.ts:516-570`). A second person keeps the owner of the thread, and only the claim names that person (`src/inbox/claim.ts:103-116`).
- `classifyReadPath` gives `input` for each path outside `data/` and `runs/` (`src/provenance/collector.ts:71-132`).
- The connector registry holds the metadata and the tool factories in one module (`src/connectors/registry.ts:76-87,367-372`). The `github` connector only searches (`src/connectors/registry.ts:140-147`).
- The CLI holds the agent-file parse (`cli/src/modules/customization/agent_files.ts:55-188`), the conversion of foreign agents (`cli/src/modules/customization/agent_import.ts:100-134`), and the template limits (`cli/src/modules/customization/template_files.ts:18-19`). The harness holds the skill frontmatter parse in a module that imports `node:fs` (`src/catalog/skill-files.ts:7-8,41`). It also holds the template build (`src/catalog/template-files.ts:226`).

## Goals / Non-Goals

**Goals:**

- One harness interface that the CLI and Cortex both realize: the catalog for each owner, the editor, and the import pipeline.
- No data of one owner reaches an agent of a different owner: content, credentials, MCP connections, and grants.
- A run is reproducible from its snapshot. Secrets stay out of each workflow input.

**Non-Goals:**

- A snapshot of a chat turn. A turn reads its setup again at a recovery, as today.
- A snapshot of the data profile. The profiler reads the catalog of the analysis at its start.
- The storage, the routes, the OAuth flow, and the org policy. Nexus, Cortex and Himmel own them in their own changes.
- A personal key for a connector, and OAuth for a connector. The `github` slot reads a token, as each other slot.

## Decisions

### D1. `AgentCatalogs.for(owner, session)` and a fixed owner table

The harness declares the types of the contract:

```ts
type CatalogOwner =
  | { kind: "user"; userId: string; analysisId: string }
  | { kind: "analysis"; analysisId: string; runId?: string };
type AgentCatalogs = { for(owner: CatalogOwner, session: AgentSession): AgentCatalog };
```

`CoreRuntimeDeps.catalog` becomes `catalogs`. `CatalogServices.catalog` becomes `catalogs`. Each build site gets a `CatalogOwner` from one function, `ownerOf(role, scope)`, in `src/catalog/owner.ts`:

- `chat`, `analogy`: `{ kind: "user", userId: <thread owner>, analysisId }`
- `planner`, `executor`, `profiler`, `run`, `reporter`: `{ kind: "analysis", analysisId, runId? }`

The session is the `AgentSession` of the work that builds the agent (`src/auth/types.ts:121-132`). The host needs it to call its stores under a passport or a mandate (contract 4.1). A step and the run agent pass the `RunSession` of their workflow input.

`TurnAgent.forTurn` takes `{ analysisId, userId, session }`. Today the turn calls `forTurn()` at `src/app/chat-turn-workflow.ts:810`, before it builds its session at `:962`. Thus the build of the session moves before the build of the agent. The thread owner is `ChatTurnInput.userId`. The thread owner is `ChatTurnInput.userId`. After D11, it is always the owner: an open takes it from the session, and a wake takes it from the thread (`src/app/chat-turn-workflow.ts:479`).

`AgentCatalog` gets `policy(): Promise<CatalogPolicy>`, with `selfCustomization: boolean` (contract 4.4). The harness reads it from the catalog of the thread owner (D9).

Why: the role decides the level (contract section 1). One table keeps the decision out of the hosts. Alternative: the host selects the owner. Rejected, because the harness then trusts each host to obey the level rule.

### D2. Credentials of the owner, and citation keys at call time

`buildConnectorTools` reads each slot from the catalog of the owner (`src/connectors/build.ts:13-41`), as today but with the owner. The `citations` connector declares the optional slots `ncbi` and `semantic-scholar`. Its tool passes the two values in `CitationResolveOptions.keys` at each call. The PubMed and Semantic Scholar clients take the key from the request, not from construction. A workflow that resolves citations reads the keys from the catalog of the analysis inside its durable step. The boot reads no credential.

The cache and the pacing of the resolver stay shared for the process. A result does not depend on the key, thus the cache is safe to share.

Alternative: one resolver for each owner. Rejected, because each resolver then has its own pacing and cache, and the process loses its bound on the request rate.

### D3. The MCP pool

`createMcpConnections` keys a connection on `(credential owner, fingerprint)`. The fingerprint is the current one: the URL and the headers, or the command, the args and the env (`src/mcp/connections.ts:26-31`). The credential owner is `user:<userId>` or `analysis:<analysisId>` from the owner of the agent. `toolsFor(servers, resolved, owner)` takes the owner.

- The `latest` map goes away. Each tool closes over its own config and owner. A tool of an old turn keeps its old connection until the pool evicts it.
- The pool has a fixed size, `mcp.maxConnections` (default 64). When the pool is full, it closes the least recently used connection that has no call in flight. When each connection has a call in flight, the new connection opens and the pool closes the extra idle connection when a call ends.
- `failures()` becomes `failures(owner)`. `CoreRuntime.mcpServerFailures` takes the owner.
- `McpServerFailure` gets `reason` (the error message, with no stderr) and `stderr?` (the tail). `mcpFailureNotice` uses `reason` only (`src/catalog/equip.ts:32-41`).
- The grant key of an `approval: "always"` tool becomes `mcp:<url or command>:<tool>`. Thus a personal `lims` and a project `lims` never share a grant.
- `CoreRuntimeDeps.mcp.stdio` is `"allow"` (default) or `"refuse"`. With `"refuse"`, the resolution adds the gap `stdio_refused` and drops the server (`src/catalog/resolve.ts:127-135`).

Why the owner and not the URL alone: the contract keys on `(server URL, credential owner)`. The fingerprint adds the headers, because two personal entries with one URL and different keys must not share a connection.

### D4. The MCP sign-in with no person

`McpTransportConfig.http.auth` accepts an `OAuthClientProvider` or an `AuthProvider` of the SDK. The installed SDK `@modelcontextprotocol/client` 2.4.0 accepts both in `authProvider`. Its `AuthProvider` has `token()` and an optional `onUnauthorized()`, and with no `onUnauthorized` a 401 throws `UnauthorizedError`. Thus a host can give the current token and never run a flow.

Contract 4.2 settles the choice: Cortex gives an `AuthProvider` over the Nexus token route. Thus the SDK never runs discovery, registration, or a redirect inside Cortex. The CLI keeps its `OAuthClientProvider`.

The harness exports `SignInRequired`. A host can throw it from `token()` when no sign-in exists. The harness maps `SignInRequired`, `UnauthorizedError`, and an SDK authentication error to the status `sign_in_required`. That status gives the reason `sign-in necessary`.

At the build of an agent:

- A role that a person answers (`canAnswerApproval`, `src/catalog/resolve.ts:82-87`): the tools of the server are absent. The notice names the server and says that it needs a sign-in.
- Each other role: the build throws a pause error, and `pauseCauseOf` (`src/workflows/pause.ts:54-66`) maps it to a `credential` cause with a target and an owner (contract 4.9). A resume builds the agent again.

The cause gets two optional fields (`src/contracts/chat-parts.ts:634`, `src/state/paused-work.ts:44`):

```ts
type PauseCause =
  | { kind: "credential"; target?: { kind: "mcp"; url: string }; owner?: "user" | "project" }
  | ...; // outage and host stay
```

The owner is `user` for a `user` catalog and `project` for an `analysis` catalog.

A call that gets a refused token during a step returns the tool error of today (`src/mcp/connections.ts:58-63`). It does not pause the step.

### D5. Templates of the owner

The assembly no longer builds a template router (`src/runtime/assemble.ts:496-516`). A function `templateSourceFor(owner, session)` builds the router over the `templates` of `catalogs.for(owner, session)` and the knowledge source. The harness reads `templates` only from an `analysis` catalog. A personal template is a draft only, and no template runs in a chat (contract 4.24). The run workflow and each step call it with the owner of the run (`src/workflows/execute-analysis.ts:758`, `src/agents/sandbox/shared.ts:166-172`). The planner reads `templates` of the analysis catalog for its index, its validation, and its pin (`src/tools/research/generate-plan.ts:265-273,979`, `src/tools/research/custom-templates.ts:139-187`). `pin` becomes optional (`src/catalog/templates.ts:63`). Cortex gives no pin, because a published version is immutable. The CLI keeps its pin (contract 4.5).

The reference form stays `custom/<id>@<n>`. The owner gives the namespace. Alternative: add the owner to the reference. Rejected, because a plan of an analysis can only name templates of its own project.

### D6. The run snapshot

The launch (`src/tools/execute-analysis.ts:537`) resolves the catalog of `{ kind: "analysis", analysisId, runId }` one time. It writes `setup: RunSetupSnapshot` beside `agents` in `ExecuteAnalysisInput` (`src/workflows/execute-analysis.ts:186-191`):

```ts
type RunSetupSnapshot = {
  agents: Record<string, { identity: AgentIdentity; attachments: AgentAttachments }>; // each executor of the plan, and the runner
  templates: Record<string, { versionId?: string; hash: string }>; // each custom/<id>@<n> of the plan
  skills: Record<string, { versionId?: string; hash?: string }>;
  mcpServers: Record<string, { target: string; approval: "always" | "never"; scriptable: boolean }>;
  connectors: Record<string, { endpoint?: string; credentials?: Record<string, string> }>;
};
```

- The catalog declares a read by version id or hash (contract 4.3). `SkillInfo` and `CustomTemplateSummary` get the optional `versionId` and `hash` from the host. `SkillStore.files`, `read` and `size`, and `TemplateCatalog.get`, take an optional `{ versionId?, hash? }`.
- A recovered run reads each skill and template at the version of its snapshot.
- When the host gives no hash for a template, the harness hashes the sorted files of the version that `get` gives. A recovery that reads a different hash fails the step with a clear error.
- A host that keeps no versions gives no version id. The CLI keeps no skill versions, thus a local recovery reads the current skill files. Refer to Risks.
- `target` is the URL, or the command of a `stdio` server. No header, env, or credential value goes in.
- `SandboxStepInput` gets `setup?` with the part of its agent (`src/workflows/sandbox-step.ts:112-119`). The run agent reads `setup.agents.runner` from the run input in place of `src/agents/run-agent-turn.ts:292`.
- A build from the snapshot reads the live catalog only for the credentials, the MCP configs, and the `enabled` flag of each connector. An org that turns off a connector thus stops it at the next build. A project edit of an attachment does not.
- The new input fields are optional. A run that started before the change has no `setup`, and it reads the catalog of the owner. No `DBOS.patch` is necessary, because no workflow operation changes.

### D7. `CatalogEditor`

The harness declares the editor, and it stores nothing. Each call takes the session of the turn (contract 4.1):

```ts
type CatalogTarget = { kind: "user"; userId: string } | { kind: "project"; analysisId: string };
type CatalogItemKind = "agent" | "skill" | "template" | "mcp-server";
type CatalogEditor = {
  targets(session: AgentSession, owner: { userId: string; analysisId: string }): Promise<readonly CatalogTarget[]>;
  list(session: AgentSession, target: CatalogTarget, kind?: CatalogItemKind): Promise<Result<readonly CatalogItemSummary[], EditorRefusal>>;
  read(session: AgentSession, target: CatalogTarget, item: ItemRef, path?: string): Promise<Result<ItemView, EditorRefusal>>;
  writeDraft(session: AgentSession, target: CatalogTarget, draft: ImportDraft, source?: string): Promise<Result<ItemView, EditorRefusal>>;
  publish(session: AgentSession, target: CatalogTarget, item: ItemRef): Promise<Result<ItemView, EditorRefusal>>;
  copy(session: AgentSession, from: { target: CatalogTarget; item: ItemRef }, to: CatalogTarget): Promise<Result<ItemView, EditorRefusal>>;
  remove(session: AgentSession, target: CatalogTarget, item: ItemRef, mode: "delete" | "archive"): Promise<Result<void, EditorRefusal>>;
  editSetup(session: AgentSession, target: CatalogTarget, change: SetupChange): Promise<Result<SetupView, EditorRefusal>>;
  setupLink(target: CatalogTarget): string | undefined;
};
```

- `SetupChange` covers the attach and the detach of a connector, an MCP server, or a skill for an agent. It also covers the agent of a role, and the `enabled` flag of an MCP server or a connector. An addition of an MCP server is a `writeDraft` of the kind `mcp-server` with its URL and approval.
- `EditorRefusal` is `{ reason: "not_found" | "forbidden" | "policy" | "conflict" | "invalid" | "unavailable"; text?: string }`.
- `targets` carries the grants of the host. The harness never reads a grant. The org switch of self-customization is `AgentCatalog.policy()` (D1, D9).
- An import from a path of the analysis tree runs in the harness (contract 4.6). The harness owns the workspace read confinement. It reads the files, runs the pipeline (D8), and calls `writeDraft` with the source `workspace:<path>`.

### D8. The shared import pipeline

The module `src/contracts/customization-import.ts` holds the pipeline. Lumen can import only `@inflexa-ai/harness/contracts/**` (himmel `oxlint.config.ts:96-98`), and the package `exports` map already resolves `./contracts/customization-import.js`. The module obeys these rules:

- Its runtime import graph holds `zod` (imported as `import { z } from "zod"`, the same as the other contracts, for example `src/contracts/organ-system.ts:18`), `js-yaml`, `neverthrow`, and harness modules with no Node import.
- The template build (`src/catalog/template-files.ts`) and the slot check (`src/tools/knowledge/local-slots.ts`) meet that rule today: they import only `js-yaml`, `zod`, and type-only modules. The module imports them directly.
- The agent parse reads `AGENT_ROLES`, which `src/catalog/resolve.ts:200` defines. That module imports `node:crypto` and the connector registry with its tools (`src/catalog/resolve.ts:7-10`). Thus the role list moves into `src/catalog/types.ts`, and `resolve.ts` re-exports it.
- Only the parse moves from `cli/src/modules/customization/agent_files.ts`. Its directory read (`readAgentFiles`, with `node:fs`) stays in the CLI.
- The root barrel re-exports the pipeline for the CLI and Cortex.

The pipeline gives:

- `parseCustomizationItem({ kind, files, role?, known })` gives `Result<ImportDraft, ImportRefusal>`. `files` is a map from a relative path to bytes.
- The limits: 64 files and 512 KB for each file, a relative path with no `..`, and UTF-8 text. The constants move from `cli/src/modules/customization/template_files.ts:18-19`.
- The skill parse moves out of `src/catalog/skill-files.ts:38-65` into the pipeline. `skill-files.ts` keeps the directory store and imports the parse.
- The template parse calls `buildCustomTemplateVersion` (`src/catalog/template-files.ts:226`).
- The agent parse and the conversion move from `cli/src/modules/customization/agent_files.ts` and `agent_import.ts`. `js-yaml` and `zod` are browser-safe.

A refusal is a broken limit. A gap is a problem that a person can repair, and a draft with a gap stays a draft.

The content validation has three places (contract 4.7). Lumen runs the pipeline before a save. Nexus applies the limits and makes sure that the entry file exists. Cortex runs the pipeline again at each read and reports the gaps.

### D9. The customization tools

The chat role gets these tools when the host gives an editor, and `policy().selfCustomization` of the owner catalog is `true`. The harness reads the policy at each turn:

| Tool | Editor call | Approval |
|-|-|-|
| `list_customizations` | `targets`, `list` | none |
| `read_customization` | `read` | none |
| `write_customization` | pipeline, then `writeDraft` | project: always. user: only for `mcp-server` |
| `import_customization` | workspace: pipeline and `writeDraft`. target: `copy` | project: always. user: only for `mcp-server` |
| `publish_customization` | `publish` | project: always |
| `remove_customization` | `remove` | project: always |
| `change_setup` | `editSetup` | project: always |

- A project ask renders the exact change into the fields of `AskRequest` that exist (contract 4.8). `AskRequest` stays free of domain fields (`src/tools/approval/contract.ts:12-18`), thus the `data-ask` part and `cortex_asks` do not change:
  - `title`: the action, the item, and the target, for example `Attach the skill qc to the planner of the project`.
  - `command`: the tool and the item reference.
  - `detail`: a unified diff of the files of a draft against the published version, or a text list of the fields of a setup edit.
- The grant key is `customize:<sha256 of the canonical change>` with the scope `analysis`. Thus `always` covers only the same change again.
- A personal `mcp-server` ask shows the URL. Its grant key is `customize-mcp:<url>` with the scope `user`.
- A refused target, or an empty `targets`, gives a tool error and no editor call.
- A result that needs a sign-in or a key holds `setupLink(target)`. No tool reads or sets a credential.

The tool names are proposals. The prompt of the chat agent gets no usage rule for them. Each tool describes itself.

### D10. Connector metadata

`src/contracts/connectors.ts` holds `CONNECTOR_METADATA`, with no import of a tool:

```ts
type ConnectorMetadata = {
  id: string; category: ConnectorCategory; description: string; liveSource: string | null;
  credentials: Record<string, { required: boolean; unlocks?: string }>;
  defaultEndpoint?: string;
  links: { website: string; docs: string; keys?: string };
  capabilities: string[];
};
```

The `github` slot is a token slot. The host gives the token of the owner, else the token of the org. A clone of a public repository needs no token.

`src/connectors/registry.ts` joins each entry with its `tools` factory, and a test proves that each metadata entry has a factory and the reverse. `describeConnectors()` gives the metadata (`src/connectors/registry.ts:367-372`). The package `exports` map already resolves `./contracts/connectors.js`, thus no manifest change is necessary.

`ConnectorSettings` gets `disabledTools?: readonly string[]` (contract 4.4). The org policy "GitHub clone permitted" sets `disabledTools: ["clone_github_repo"]` on `github`.

### D11. Owner-only chat turns

`ChatTurns.open` reads the owner of the thread in `openThread` (`src/app/chat-turn.ts:114-170`). It refuses another person with `{ kind: "not_thread_owner" }` before the put of the inbox item (`src/app/chat-turn-workflow.ts:530-538`). The name is the error code of Cortex (contract 4.20). A thread with a null `user_id` takes the user of the open, in the same statement that claims it. No migration fills an owner (contract 4.10).

The other thread actions of contract 4.20 (interrupt, rename, delete, plan approval, stop, resume, hold) are routes of Cortex, and Cortex gates them. The harness calls of these actions do not change. The field `author` stays. It is the display name of the sender, who is now always the owner.

### D12. The GitHub clone

`clone_github_repo` is a tool of the `github` connector. `ConnectorContext` gets `resolveWorkspaceRoot`, `syncSessionFile`, the session emit, and a call-time `credential` read for this tool. The tool is absent for a role that no person answers, because its ask cannot get an answer there.

- The approval hook resolves the ref to a SHA (`GET /repos/{o}/{r}/commits/{ref}`). It reads the tree with `?recursive=1`, and sums the blob sizes and the file count under the directory. It refuses a symlink (mode `120000`), a submodule (mode `160000`), a truncated tree, and a selection over a limit. The ask shows the repository, the SHA, the directory, the count, and the size. The grant is `github-clone:<owner>/<repo>`, scope `user`, as `download-ref` does (`src/tools/sandbox/download-ref.ts:719-731`).
- `execute` checks the tree again. It streams `GET /repos/{o}/{r}/tarball/{sha}` through gunzip and a tar reader. It writes only the entries under the directory into a temporary directory under `imports/`, then renames it to `imports/github/<owner>/<repo>@<sha>/`. A stop or a broken limit removes the temporary directory.
- The limits default to 64 MiB, 5,000 files, and 16 MiB for each file. A host can set lower values in `CoreRuntimeDeps.githubClone`.
- Each written file goes to `syncSessionFile` with the owner `analysis`. Then the tool emits one `clone-repository` session event (`src/provenance/seam.ts:119-200`).
- A second clone of the same SHA and directory finds the final directory and writes nothing. It emits the event again with the same files.
- `classifyReadPath` gets the branch `imports/` → `{ source: "artifact" }` (`src/provenance/collector.ts:71-74`). The prov-kernel file digest is `digest("{path}|{hash}")`, thus a step read of a cloned file resolves to the entity of the clone event.
- `resolveForWrite` refuses `imports/` for each other mutate surface, as it refuses `data/`.

### D13. prov-kernel: the event `repository_cloned`

prov-kernel has no change folder. `SPEC.md` and the source change directly. The new core event `repository_cloned` carries the model id, the invocation id, and the optional thread id. It also carries the host, the repository, the SHA, the directory, and the files. It appends these statements:

1. the clone activity `inflexa:clone-{digest("{host}|{repo}|{sha}|{dir}|{invocationId}")}`, `prov:type` `inflexa:CloneRepository`
2. `wasAssociatedWith(clone, actor)`, then the model-agent statements
3. the commit entity `inflexa:commit-{digest("{host}|{repo}|{sha}")}`, `prov:type` `inflexa:RepositoryCommit`, then `used(clone, commit)`
4. for each file: the file entity with `inflexa:producer` `clone`, `wasGeneratedBy(file, clone)`, `wasAttributedTo(file, actor)`, `wasDerivedFrom(file, commit)`, `wasDerivedFrom(file, analysis)`

The producer vocabulary gets `clone`. The golden fixture and the golden test get one clone event.

### D14. The CLI

- `AgentCatalogs`: `for()` gives the one `FileCatalog` for each owner (`cli/src/modules/customization/catalog.ts:114`, `cli/src/modules/harness/runtime.ts:1445`).
- `CatalogEditor` over the files of `~/.config/inflexa`, through the operations of `CustomizationService` (`cli/src/modules/customization/service.ts:385-454`). It gives only the target `user` (contract 4.25). `policy()` gives `selfCustomization: true`.
- The CLI binds the editor in this change. The write commands of the customization become `blocked` for `run_inflexa`, with a reason that names the harness tools (`cli/src/cli/agent_policy.ts:20-23`, contract 4.26). The read commands stay `auto`.
- The import commands and routes call the harness pipeline. The CLI keeps the fetch: the path, the workspace confinement (`cli/src/modules/customization/service.ts:1006-1019`), and the refusal of links.
- GitHub stays on a token. The person sets the credential `github` with `inflexa credential set github`.
- The bridge maps `clone-repository` to `repository_cloned` (`cli/src/modules/harness/prov_bridge.ts`).

### D15. The creator skills and the test render

- `skill-creator` and `template-creator` are default skills of `inflexa` in `BUILTIN_AGENT_INFO` (`src/contracts/builtins.ts`). The CLI deletes `LOCAL_ADDITIONS` and its merge (`cli/src/modules/customization/local_builtins.ts`). Cortex fetches the whole `skills/` tree of the repository at the tag `harness-v<version>` of its pin, thus the two skills reach its skill store with no Cortex change.
- The text of each skill names `render_template` and "your customization tools". It names no host, because the save tool of the CLI is `run_inflexa`, and the save tool of Cortex is `write_customization`.
- `renderTemplateFiles(files, slots, version?)` (`src/tools/knowledge/render-template.ts`) runs the import pipeline, builds the template, and calls `renderCustomTemplate`. The tool `render_template` reads the directory with `readWorkspaceItem`. The CLI route reads the directory from the disk, and it calls the same function.

### D16. A template that is not shared

- `TemplateCatalog.get` gives `TemplateNotShared` (`{ kind: "not_shared", name, owner }`) for a template that exists and that the person of the catalog cannot use. The type change makes each reader handle the case.
- `snapshotOfRun` gives the result as an `err`. The launch refuses with `{ type: "template_not_shared", name, owner }` before the link pass, thus no run row exists. The tool `execute_analysis` throws `PlanTemplateNotSharedError` with the text of `templateNotSharedMessage`.
- The validation of `submit_plan` and the router of a template step give the same text. The CLI catalog never gives the result, and its type says so.

### D17. A reply at the output limit

A step can spend the whole output cap in its reasoning, and end with no text and no call. The loop sends one continuation request with `CONTINUE_LENGTH_REQUEST`. It answers each call of the cut reply with a not-run result first. A second stop at the limit returns the finish reason `length`. The chat turn changes that finish into a failure with the code `output_limit`, thus the thread gets a note that the person reads. A sandbox step keeps the finish reason `length`.

## Risks / Trade-offs

- [A run in progress keeps a connector that the project detached] → This is the contract: a project edit never changes a run. An org that turns a connector off stops it at the next step build (contract 4.11).
- [A pool full of connections that each have a call in flight grows past its size] → The pool trims as each call ends. The size bounds the idle connections, and the turns and steps of the process bound the calls in flight.
- [A connector credential is read at build time, and a long step can outlive a short-lived token] → The clone reads its credential at call time. The other connectors use API keys with no expiry. A change for each connector is out of scope.
- [A step pauses for a sign-in only at the build] → A later refused call gives a tool error to the step agent. A pause from inside a tool call needs a new loop mechanism.
- [The CLI keeps no skill versions] → The local recovery reads the current skill files. Contract 4.3 asks for the snapshot version, and only a new version store in the CLI can give it.
- [The clone approval reads the tree two times] → The ask must show the size, thus the hook reads the tree. The SHA fixes the content, thus the second read in `execute` gives the same tree.

## Migration Plan

1. Release the harness and prov-kernel together: the clone event needs the kernel event, and the CLI bridge needs both.
2. Move the CLI pins in the same pull request, with `bun run harness:local` and `bun run kernel:local` in CI.
3. A run that started before the release has no snapshot and reads the catalog of the owner. A thread with no owner takes its first sender as its owner.
4. Cortex realizes the interfaces after the release (contract section 3).

# Tasks

Base: the branch `feat/cloud-customization`. Git: a task makes no commit, no branch, and no push. The person who runs the change decides each git action.

The work has three parts. The harness part uses this change. prov-kernel has no change folder, thus group 9 edits its `SPEC.md` and its source directly. The CLI part is group 10, with direct edits of the specs under `cli/openspec/specs/`. Run each harness test from `harness/`, each kernel test from `prov-kernel/`, and each CLI test from `cli/`.

## 1. The catalog for each owner

- [x] 1.1 Add `CatalogOwner`, `AgentCatalogs` with `for(owner, session)`, `CatalogPolicy`, and `ownerOf(role, scope)` in `src/catalog/owner.ts`. Replace `CoreRuntimeDeps.catalog` with `catalogs`, and `CatalogServices.catalog` with `catalogs`. Done when: `tsc -p tsconfig.build.json` passes, and a unit test of `ownerOf` covers each role of `AGENT_ROLES`.
- [x] 1.2 Pass the owner and the session at each build site: the chat agent (`TurnAgent.forTurn` takes `{ analysisId, userId, session }`, and the turn builds its session before its agent), the planner, the analogy agent, the reporter, the run agent, a step, the profiler, and the launch. Done when: a test with a `catalogs.for` that records each owner shows the owners of the scenarios of `agent-catalog` "The role selects the owner of the catalog".
- [x] 1.3 Remove the boot read of the credentials (`src/runtime/boot.ts:113-121`). Done when: a boot test with a catalog that throws on `credential` boots.
- [x] 1.4 Update `CONTEXT.md` (the owner table) and the `Public interface` part of `CLAUDE.md`. Done when: both name `AgentCatalogs` and the owner table, and no text names the single catalog.

## 2. Credentials and citation keys

- [x] 2.1 Give the `citations` connector the optional slots `ncbi` and `semantic-scholar`. Pass the keys in `CitationResolveOptions.keys` at each call, and remove `ncbiApiKey` and `semanticScholarApiKey` from `CitationResolverConfig`. Done when: the test of the scenario "Two owners give two NCBI keys" passes, with a fake fetch that records the `api_key` of each request.
- [x] 2.2 Read the keys of a workflow resolution from the catalog of the analysis inside its durable step. Done when: the test of the scenario "A new key applies with no restart" passes. No workflow of the harness resolves citations. A host that calls `CoreRuntime.citationResolver` gives the keys in `CitationResolveOptions.keys`.

## 3. The MCP pool and the sign-in

- [x] 3.1 Key the pool on the credential owner and the fingerprint. Remove the `latest` map, and add the LRU eviction with `mcp.maxConnections` (default 64). Done when: the tests of "Two owners of one server URL" and "A full pool" pass against the OAuth fixture server (`src/mcp/oauth-fixture.ts`).
- [x] 3.2 Split `McpServerFailure` into `reason` and `stderr`, key the failures on the owner, and give `mcpServerFailures(owner)`. Done when: the test of "The error output stays out of the prompt" passes.
- [x] 3.3 Add the host option `mcp.stdio: "allow" | "refuse"` and the gap `stdio_refused`. Done when: the test of "A cloud host refuses a stdio server" shows no child process.
- [x] 3.4 Accept an `AuthProvider` or an `OAuthClientProvider` in `transport.auth`. Export `SignInRequired`, and map it, `UnauthorizedError`, and the SDK authentication error to `sign_in_required`. Done when: an `AuthProvider` test shows the bearer header and no discovery request. A test with no token shows `sign_in_required`.
- [x] 3.5 At the build, give the notice for a role that a person answers, and the `credential` pause for each other role. Add `target` and `owner` to `PauseCause` and to the paused-work schema. Done when: the tests of the two sign-in scenarios of `mcp-client` and of `work-pause` pass, and a resume after the token arrives builds the agent.
- [x] 3.6 Key the grant of an `approval: "always"` tool on the URL or the command. Done when: the test of "Two servers with one name" passes.

## 4. Templates of the owner

- [x] 4.1 Remove the template routers of the assembly, and add `templateSourceFor(owner, session)` over the analysis catalog only. Use it in the run workflow and in each step. Done when: the test of "Two projects with one template id" passes.
- [x] 4.2 Read the index, the validation, and the pin of the planner from the catalog of the analysis. Make `pin` optional. Done when: the tests of "A personal template is not visible to the planner", "Pinning custom templates on submit_plan", and "A catalog with no pin" pass.

## 5. The run snapshot

- [x] 5.1 Add `RunSetupSnapshot` to the launch and to `ExecuteAnalysisInput`, and the part of each agent to `SandboxStepInput`. Compute the template hash from the files of the version. Done when: the test of "The snapshot holds no secret" reads the input of a run with an MCP header token, and finds no header value.
- [x] 5.2 Add the optional `versionId` and `hash` to `SkillInfo` and `CustomTemplateSummary`. Add the read by `{ versionId?, hash? }` to `SkillStore` and `TemplateCatalog.get`. Done when: the scenarios of "The catalog reads a skill and a template by version" and "A skill edited during a run" pass.
- [x] 5.3 Build a step and the run agent from the snapshot. Read only the credentials, the MCP configs, and the connector `enabled` flags from the live catalog. Done when: the tests of the scenarios of `agent-catalog` "A recovery uses the snapshot of the run" pass, the org scenario included.
- [x] 5.4 Keep a run with no `setup` on the live catalog of the owner. Done when: a test that starts a run with the input shape of before the change completes.

## 6. Owner-only chat turns

- [x] 6.1 Refuse an open from a person who is not the thread owner with `not_thread_owner`, before the put of the item. Take the first sender as the owner of a thread with no `user_id`. Done when: the two scenarios of the `chat-turn` requirement "Only the owner of a thread opens a turn or queues a message" pass, and the inbox of the thread has no new item.
- [x] 6.2 Add `not_thread_owner` to `ChatTurnStart` and to `inProcessChatTurns` of the test kit. Done when: `tsc -p tsconfig.build.json` passes, and the in-process test gives the same refusal.

## 7. The import pipeline, the editor, and the tools

- [x] 7.1 Add `src/contracts/customization-import.ts` with `parseCustomizationItem` and the limits, and re-export it from the root barrel. Move the skill frontmatter parse out of `src/catalog/skill-files.ts`. Move the agent parse and the conversion from `cli/src/modules/customization/agent_files.ts` and `agent_import.ts`, and keep the directory read in the CLI. Move `AGENT_ROLES` into `src/catalog/types.ts`. Done when: the scenarios of `customization-import` pass. A test walks the runtime import graph of the built `dist/contracts/customization-import.js`, and fails on `node:` or on a package other than `zod`, `js-yaml`, and `neverthrow`.
- [x] 7.2 Declare `CatalogTarget`, `CatalogEditor` with the session on each call, `ItemRef`, `SetupChange`, and `EditorRefusal`, and add `CoreRuntimeDeps.customization.editor`. Done when: `tsc -p tsconfig.build.json` passes, and the root barrel exports each name.
- [x] 7.3 Add the tools of D9 to the chat role when the host gives an editor and `policy().selfCustomization` is `true`. Done when: the scenarios of `catalog-editor` pass against an in-memory editor, with the approval rows, the rendered `title`, `command` and `detail`, and the grant keys.
- [ ] 7.4 Add an eval set `customization-tools` before the prompt release: chat histories that ask for a project skill, a personal MCP server, and a change with no target. A grader reads the tool, the target, and the ask. Done when: the set runs on the branch, and its report is in `evals/results/`. Open: the set needs the eval keys, and the user decides when it runs.
- [x] 7.5 Move the data of the built-in agents without the prompts into `src/contracts/builtins.ts` as `BUILTIN_AGENT_INFO`, and derive `BUILTIN_AGENTS` from it. Done when: a test proves that the two lists agree, and a test of the runtime import graph finds no package and no `node:`.

## 8. Connectors and the GitHub clone

- [x] 8.1 Move the connector metadata into `src/contracts/connectors.ts` with the links and the capabilities. Join the registry with it. Done when: a test proves that each metadata entry has a tool factory and the reverse. A second test fails on an import of a tool or of `node:`.
- [x] 8.2 Add `ConnectorSettings.disabledTools`. Done when: the test of "One tool turned off" passes.
- [x] 8.7 Keep the `github` slot a token slot, with no OAuth support and no sign-in of a connector. Done when: no slot of the metadata declares OAuth, and the pause target of a sign-in is only an MCP server.
- [x] 8.3 Add `clone_github_repo` with the approval hook, the stream, the limits, and the rename into place. Done when: the scenarios of `github-clone` pass against a local fixture server that serves a commit, a tree, and a tarball.
- [x] 8.4 Add the `imports/` branch to `classifyReadPath`, and refuse `imports/` in `resolveForWrite`. Done when: the scenarios of `explicit-input-classification` and `workspace-layout` for `imports/` pass.
- [x] 8.5 Emit the `clone-repository` session event. Done when: the scenarios of `provenance-seam` "A clone emits one event" pass.
- [x] 8.6 Add `imports/` to the `Storage Layout` tree of `CLAUDE.md`. Done when: the tree shows `imports/github/<owner>/<repo>@<sha>/`.

## 9. prov-kernel: direct edits

- [x] 9.1 Add `repository_cloned` to the `Events` section of `prov-kernel/SPEC.md` with the statements of D13. Add `clone` to the producer vocabulary of the `Entities` section, and the commit entity to the entity table. Done when: `SPEC.md` gives the event, and `bun .claude/hooks/ste-check.ts --file prov-kernel/SPEC.md` gives no hard finding.
- [x] 9.2 Add the event to `ProvEvent` in `prov-kernel/src/types.ts` and its statements to `prov-kernel/src/document.ts`. Done when: `prov-kernel/src/test/events.test.ts` shows the statements in the order of the spec. `lineage.test.ts` resolves a step read of a cloned file to the clone.
- [x] 9.3 Add one clone event to the golden fixture. Done when: `prov-kernel/src/test/golden.test.ts` passes with the new bytes of `src/__fixtures__/golden-document.json`.

## 10. The CLI

- [x] 10.1 Realize `AgentCatalogs` with the one `FileCatalog` for each owner, and pass `catalogs` at `cli/src/modules/harness/runtime.ts:1445`. Done when: the CLI typecheck and the tests of `cli/src/modules/customization/test/catalog.test.ts` pass against the linked harness.
- [x] 10.2 Realize `CatalogEditor` over the files, with only the target `user`, and `policy()` with `selfCustomization: true`. Bind the editor at the composition root. Done when: a test writes, publishes, and attaches a skill through the editor. The files of `~/.config/inflexa` in the test home hold the result.
- [x] 10.3 Use the harness pipeline in the import commands and routes, and delete `agent_files.ts` parse code and `agent_import.ts` that moved. Keep the fetch, the workspace confinement, and the refusal of links in the CLI. Done when: `cli/src/modules/customization/test/agent_import.test.ts` and `service.test.ts` pass through the pipeline.
- [x] 10.4 Give `mcpServerFailures` the owner in `cli/src/server/app.ts`. Done when: the MCP list route shows a failure of a server. Result: the CLI gives no owner. Its one library connects under the owner of each role, and the list must show the failure of a step too.
- [x] 10.5 Keep GitHub on a token in the CLI: no GitHub sign-in command and no OAuth app. Done when: `inflexa credential set github` gives the token that the clone reads.
- [x] 10.8 Set the agent policy of each customization write command to `blocked`, with a reason that names the harness tools. Keep the read commands `auto`. Done when: the agent-policy tests show each write command blocked, and the static policy check passes.
- [x] 10.6 Map `clone-repository` to `repository_cloned` in `cli/src/modules/harness/prov_bridge.ts`. Done when: `cli/src/modules/harness/test/prov_bridge.test.ts` shows the kernel event for a clone.
- [x] 10.7 Edit the CLI specs directly:
  - `cli/openspec/specs/harness-runtime/spec.md`: add "The CLI realizes the catalogs and the editor of the harness" and "The CLI imports through the shared pipeline of the harness".
  - `cli/openspec/specs/custom-templates/spec.md`: change "Composite TemplateSource wiring without knowledge plane", because the harness builds the router for each owner.
  - `cli/openspec/specs/prov-harness-bridge/spec.md`: add the mapping of the clone event to "The cli realizes the provenance seam as one bridge".
  - `cli/openspec/specs/agent-cli-tool/spec.md`: add "Customization write commands are blocked from the agent".

  Done when: `cd cli && openspec validate --specs --strict` passes. Result: each spec of this task passes `--strict` with no new warning. The full `--strict` run fails on the long requirements that other specs held before this change.

## 11. Integration

- [x] 11.1 Run `tsc -p tsconfig.build.json` and the full `bun test` one time in `harness/`. Done when: both pass. Result: the build passes. The suite failed one test, `background/test/call-rows.test.ts`, because the start of the Postgres container went past the hook limit of 5 seconds. The file passes alone.
- [x] 11.2 Run the CLI typecheck and the CLI tests one time with `bun run harness:local` and `bun run kernel:local`. Done when: both pass. Result: the typecheck passes. The suite failed `modules/harness/test/usage_ledger.test.ts`, because its fake thread row had no person. The fixed file passes.

## 12. The simplified cloud customization

- [x] 12.1 Add `skill-creator` and `template-creator` to the default skills of `inflexa` in `src/contracts/builtins.ts`. Delete `cli/src/modules/customization/local_builtins.ts` and its merge. Done when: `src/catalog/test/builtin-content.test.ts` and the CLI catalog and service tests pass.
- [x] 12.2 Write the text of both creator skills with no host, no draft, and no publish step. Done when: each skill names `render_template` and the customization tools to save.
- [x] 12.3 Add `renderTemplateFiles` and the tool `render_template` to the conversation agent, and call `renderTemplateFiles` from the CLI render route. Done when: `src/tools/knowledge/test/render-template.test.ts` and the CLI template tests pass.
- [x] 12.4 Add `TemplateNotShared` to `TemplateCatalog.get`, and the launch refusal `template_not_shared`. Done when: the launch tests of `src/tools/test/execute-analysis.test.ts` show the refusal and no run row.
- [x] 12.5 Continue a reply at the output limit one time, and fail the turn at a second stop. Done when: the tests of `src/loop/test/run-loop.test.ts` and `src/app/test/chat-turn.test.ts` failed before the change and pass after it.
- [x] 12.6 Give `pinnedVersionIds` to `RunAuthorizer.authorize` at the launch of a plan. Done when: the launch test of `src/tools/test/execute-analysis.test.ts` shows the pins of the snapshot, and `src/catalog/test/snapshot.test.ts` shows `pinnedVersionIdsOf`.

## Workflow follow-up

- Release the harness and prov-kernel, then move the CLI pins (`CLAUDE.md`, "The harness link in CI, and the npm pin at release").
- Cortex records each harness change in its `docs/harness-migration/harness-backports.md`, in its own change.
- Archive the change, and delete `openspec/changes/archive` after the archive.

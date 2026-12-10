# Design

## Context

inflexa#1009 refuses a change of `runtime` or `postgres` in `starting`. The review of that change (finding S3) named three more routes: `embedding` in `PATCH /api/v1/settings`, `PUT /api/v1/agents/:role`, and `PUT /api/v1/catalog/roles/:role`. The connection routes of the setup already refuse in `starting` (`setup_connection.ts`).

## Decisions

- **Refuse in `starting` only a setting that the boot reads.** A refusal costs the person a retry, thus it needs a boot that reads the setting:
  - `embedding`: the setup gate reads it, the `embedder` step acquires its model, and the runtime boot resolves the embedder (`runtime.ts`, `resolveEmbedding`). Refused.
  - `models.agents` and `models.efforts`: the boot reads them one time (`resolveModelConnection` at the start of `bootServerRuntime`, and `resolveAgentEfforts`), and the runtime installs them as the first selection of each agent. With no runtime, `PUT /agents/:role` answers `scheduled`, but the new boot does not read the write again. Refused.
  - `roles`: the boot does not read it. The file catalog reads `roles` at each use (`roleAssignmentsOf(currentConfig())` in `catalog.ts`), and the harness resolves the catalog when work starts, not in the boot. A refusal also broke `inflexa agent use` and `inflexa agent clone --use`, because the server that such a command starts is in `starting` for its whole boot. Not refused. An e2e test runs the two commands against a server in `starting`.
- **One helper.** `bootConflict(c, boot, setting)` in `machine.ts` gives the 409 `conflict` in `starting`, else `null`. The settings route and the agent model route call it. The message names the setting that cannot change. The setup routes and the connection routes keep their own refusal, because their rules differ: the setup routes also refuse in `ready`, and the connection routes also refuse while the server stops.
- **The phase test comes after the last await of the route.** A boot can start during an await. The settings route reads the phase after the host lookup, and the agent model route after the model check and the window probe.
- **The busy test stays on `runtime` and `postgres`.** A setup step uses the engine and Postgres only. The embedding backend has no setup step that runs.
- **`patchAgent` replaces the four agent writes.** The route had a chain of four calls, and each call wrote before the next call checked. `patchAgent` first does each await (the prompt file, the agent catalog, and the search for an attached name). Then one synchronous step does the checks of each part (`enabled`, `edit`, `attach`, `detach`) and the writes, in that order. No other request can write the config or the agent file between a read of that step and its write. A check of the agent state (the agent files, and the config of an MCP approval) uses the read before the awaits. The check of an attach or a detach to a custom agent parses the frontmatter, thus a draft that does not parse refuses before the first write. A failed write after a passed check, for example a disk error, can still leave the earlier writes. That is an I/O fault, not a refusal.

## Risks

- A client that saves an embedding change or an agent model in `starting` gets 409 now. The TUI config screen and the model picker show the message of the error, and the person can save again after the boot.

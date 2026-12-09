# harness-runtime Specification

## Purpose
The embedding seam between the cli and `@inflexa-ai/harness`: a lazy, process-singleton composition root, booted by the local server (and by the dev `run --plan`), that provisions/boots the runtime (Postgres readiness, cortex schema, pre-launch ephemeral sweep, workflow registration and conversation-agent build through the harness composition root `assembleCoreRuntime`, DBOS launch), realizes every local seam (data-profile, run-engine, and conversation deps) locally, and tears down gracefully on exit. It owns the single global session-tree base. The runtime binds no listener for the sandboxes, because the harness polls each sandbox and the sandbox initiates nothing. Lives in `src/modules/harness/`.

## Requirements

### Requirement: Local realizations for every data-profile dependency

The composition SHALL realize `DataProfileDeps` from deliberate local wiring: the
`pg.Pool` built from the infra module's resolved `PostgresConnection`; the harness's
local run authorizer and no-op billing resolver; the chat provider constructed from
the RESOLVED model connection (see `model-connection`: the local proxy's
Anthropic-shaped Messages endpoint in `cliproxy` mode, the configured endpoint and
protocol in `direct` mode) through the harness's exported provider factory; the
embedding provider resolved from the
top-level `embedding` config key via `resolveEmbedder` (mode-based: in-process local
model or a DIRECT OpenAI-compatible endpoint — never through the chat connection,
which serves no embeddings route), verified with one real probe embedding through
that very provider instance BEFORE any provisioning or registration — embeddings are
consumed late in the profile workflow, so a broken embedder must fail while failure
is still free, and the probe vector's width must match the provider's advertised
`dimensions`, which sizes the per-analysis search index; a workspace filesystem and
sandbox client (Docker backend) sharing
the runtime's single session-tree base; bio-tool keys from cli config with absent keys
passed as empty; and the shared skills directory. No dependency SHALL be realized as a
fake that fabricates success — a locally unrealizable capability must fail visibly at
the point of use.

#### Scenario: Deps resolve to their designated backends

- **WHEN** the runtime composes the data-profile deps bundle
- **THEN** chat traffic targets the resolved model connection (the local proxy in `cliproxy` mode, the configured endpoint in `direct` mode), embeddings go through the resolved provider (in-process model, or directly to the configured endpoint), and everything else requires only the local Postgres and the Docker daemon

#### Scenario: Unconfigured bio keys degrade per-tool, not at boot

- **WHEN** no bio/chem API keys are configured
- **THEN** the runtime boots and profiles run; only the affected tools surface auth errors when invoked

#### Scenario: Broken embedder blocks boot before side effects

- **WHEN** the resolved embedder cannot be built from config, fails or times out on the probe embedding, or emits vectors of a width other than it advertises
- **THEN** boot fails naming the remedy, before Postgres provisioning, registration, or launch

### Requirement: Graceful runtime shutdown

On cli process exit after the runtime has booted, the system SHALL shut DBOS down
(marking in-flight workflows recoverable). Shutdown failures SHALL NOT prevent the remainder of
the exit sequence.

#### Scenario: Exit with an in-flight profile

- **WHEN** the cli exits while a profile workflow is running
- **THEN** DBOS shutdown marks it recoverable and a later runtime boot resumes it

### Requirement: Existing local reference store is mounted read-only into sandboxes

The CLI harness composition MUST give the configured reference store to the harness as `refStorePath`, whether the directory exists or not. It MUST NOT make the directory at runtime boot or at a passive launch. The harness mounts the directory read-only at `/mnt/refs` when it exists at sandbox creation. Thus Docker never makes a bind source that root owns.

#### Scenario: Deliberately created store is wired

- **GIVEN** the user or a download made the configured reference store
- **WHEN** the embedded harness runtime creates a Docker sandbox
- **THEN** the sandbox sees that host path read-only at `/mnt/refs`

#### Scenario: Missing store is not auto-created

- **GIVEN** the configured reference store does not exist
- **WHEN** the runtime boots and creates a sandbox
- **THEN** the sandbox has no `/mnt/refs` mount, and neither the CLI nor Docker makes the host directory

#### Scenario: Empty store remains distinguishable from no mount

- **GIVEN** the configured reference store exists and contains no reference data
- **WHEN** a sandbox is created
- **THEN** it gets the empty read-only mount, thus discovery reports an empty store and not a missing store

### Requirement: Sandbox engine connection follows the pinned container runtime

The harness boot MUST resolve the sandbox-engine socket of the pinned container
runtime before it makes the sandbox client. Then it MUST give the socket to
`createSandboxClient` as `engineSocketPath`. A docker pin MUST give the socket
of the current Docker context. When the resolution gives no socket, a docker pin
MUST give no socket path, thus dockerode keeps its default resolution. Thus the
image pre-pull (`ensureSandboxImage`) and the container create use the same
engine.

The boot MUST also detect the executor fact of that engine and give it to
`createSandboxClient` as `executor`. The engine runs on this machine, thus the
CLI detects the fact:

| Platform | Runtime | Engine info | Fact |
| --- | --- | --- | --- |
| macOS, Windows | docker | none | `vm`, `bindOwnership: "masked"` |
| macOS, Windows | podman | none | `vm`, `bindOwnership: "host-preserved"` |
| Linux | docker | `OperatingSystem` is `Docker Desktop` | `vm`, `bindOwnership: "masked"` |
| Linux | docker | `SecurityOptions` has `name=rootless` or `name=userns` | refused |
| Linux | docker | each other daemon | `rootful`, with the uid, the gid, and the groups of the user, and `selinux` from `name=selinux` |
| Linux | podman | `host.security.rootless` is true | `rootless-podman`, with `selinux` from `host.security.selinuxEnabled`, and `keepId` from `version.Version`: `user-and-groups` from 5.1, `user` from 4.3, else `unsupported` |
| Linux | podman | each other engine | `rootful`, with the uid, the gid, and the groups of the user |

The Docker info MUST come from the daemon that dockerode dials: the `DOCKER_HOST`
of the user, else the default socket of dockerode. It MUST NOT come from the
current context of the Docker CLI.

When the fact is `rootless-podman` with `keepId: "unsupported"`, the boot MUST
log a warning that names the Podman version, the fallback to uid 1000, and the
fix: Podman 4.3 or later. A version that the CLI cannot parse counts as older.

When the fact is `rootless-podman` with `keepId: "user"`, the boot MUST log a
warning. The warning names the cause: before Podman 5.1, the compat API reads
no container annotation, thus a sandbox cannot read the data of a project
group. It also names the supported fix: Podman 5.1 or later, or rootful Docker.

When the fact is `rootless-podman` with `keepId: "user-and-groups"` and the OCI
runtime of Podman is not crun, the boot MUST log a warning. The warning names the cause: a sandbox gets no
supplementary group of the user, thus it cannot read the data of a project
group. The warning also names the fix: use crun.

A failed socket resolution, a refused engine, or engine info that the CLI
cannot read MUST fail the boot with the dedicated error variant, before a side
effect. Setup MUST refuse rootless Docker and userns-remap with the same
message, before it writes the configuration.

Setup MUST show the executor fact in plain words: how the sandbox reaches the
files of the user, and each limit with its fix. The limits are the three
warnings of the boot, a host user that is root, and SELinux, where the sandbox
container runs with `label=disable`. Setup MUST NOT stop on a limit.

#### Scenario: Podman pin wires the compat socket and the executor fact

- **WHEN** the runtime boots with `podman` pinned, a resolvable compat socket, and rootless Podman on Linux
- **THEN** `createSandboxClient` receives that socket as `engineSocketPath` and the `rootless-podman` fact as `executor`
- **AND** sandbox containers are created on the same engine that pre-pulled the image

#### Scenario: Docker pin with no resolved socket

- **WHEN** the runtime boots with `docker` pinned on rootful Docker on Linux, and the resolution gives no socket
- **THEN** `createSandboxClient` receives no `engineSocketPath`, and it receives the `rootful` fact with the ids of the user

#### Scenario: Rootless Docker is refused

- **WHEN** setup or the boot runs with `docker` pinned, and the daemon reports `name=rootless` or `name=userns`
- **THEN** it fails with a message that names rootful Docker, Docker Desktop, and Podman as the supported engines

#### Scenario: Setup shows the executor fact

- **WHEN** setup runs on rootless Podman 4.9
- **THEN** setup says that the sandbox cannot read the data of a project group, and names Podman 5.1 and rootful Docker

#### Scenario: Podman before 4.3 keeps uid 1000 and warns

- **WHEN** the runtime boots on rootless Podman 4.2
- **THEN** `createSandboxClient` receives `rootless-podman` with `keepId: "unsupported"`, and the boot logs a warning that names the version and Podman 4.3

#### Scenario: Podman 4.3 to 5.0 loses the project groups and warns

- **WHEN** the runtime boots on rootless Podman 4.9
- **THEN** `createSandboxClient` receives `rootless-podman` with `keepId: "user"`, and the boot logs a warning that names the project groups, Podman 5.1, and rootful Docker

#### Scenario: Rootless Podman without crun warns

- **WHEN** the runtime boots on rootless Podman whose OCI runtime is not crun
- **THEN** the boot completes and logs a warning that names the project-group data and crun

#### Scenario: The budget obeys the engine

- **GIVEN** a budget of 4 cores and 8 GB, and an engine that has 2 cores and 4 GB
- **WHEN** the runtime boots
- **THEN** the sandbox client and the harness get a budget and step ceilings of 2 cores and 2 GB
- **AND** the engine keeps 2 GB for Postgres, the proxy, SearXNG, and the daemon

#### Scenario: Unresolvable podman socket blocks boot with actionable guidance

- **WHEN** the runtime boots with `podman` pinned and the socket cannot be resolved
- **THEN** boot fails with the resolution's runtime-specific message (start the machine / enable the socket service) and DBOS is not launched

### Requirement: The embedding imports through the harness barrel

Cli code SHALL import harness symbols only from the `@inflexa-ai/harness` barrel. The
barrel SHALL be extended (additive exports only) with the embedder runtime surface the
cli consumes: DBOS lifecycle (`launchDbos`, `shutdownDbos`, `DbosConfig`),
data-profile registration and trigger (with their dep/param/result types),
`StagedInput`, the sandbox client factory and its config types, the workspace
filesystem factory, the run-engine surface: sandbox-step and
execute-analysis registration (with dep/input/result and agent-build context types),
the sandbox agent catalog factory, plan schema and validation (`AnalysisPlanSchema`,
`validatePlan`), plan persistence (`upsertPlan`, `loadPlan`), run
state (insert/query/update run rows, step-execution queries, the dedup-collision
error), the run launcher, and the scheduled-workflow registration functions; the
provider error surface (`ProviderError`, `toProviderError`); and the conversation
surface: the composition root and its dep types (`assembleCoreRuntime`, the
`CoreRuntimeDeps` family), the thread-agent resolution surface (`ThreadAgentResolver`,
`UnregisteredThreadType`, the `ThreadType` vocabulary), the chat-turn preparation and
persistence functions with their types (`prepareChatTurn`, the thread store/history
factories, `StoredMessage`), the history display readers (`contentToCortexMessages`,
`createCardResolver`), the streaming-chat provider wrapper (`createStreamingChat`) and
`AgentChat`, the pass-through run step (`passthroughStep`), the ephemeral pre-launch
sweep (`sweepEphemeralWorkflows`), the unavailable preview publisher, the
`contracts/` chat-event and chat-part types, and the tool-call-detail authoring
aids (`DETAIL_MAX_LENGTH`, `normalizeDetail`).

A cli `describeCall` hook that pre-empts truncation SHALL gate on `DETAIL_MAX_LENGTH`
from the barrel. A copy of the number in cli code drifts when the harness retunes
its own cap. The hook then states a bound the emit site does not enforce.

#### Scenario: No deep imports in cli code

- **WHEN** the cli's harness-facing modules are inspected
- **THEN** every harness import resolves from the package barrel, none from deep subpaths

#### Scenario: The turn engine reaches the resolver through the barrel

- **WHEN** the turn engine types its resolver argument and its refusal outcome
- **THEN** `ThreadAgentResolver` and `UnregisteredThreadType` resolve from the package barrel

### Requirement: Local realizations for every analysis-run dependency

The composition SHALL realize the sandbox-step and execute-analysis dep bundles from
deliberate local wiring, reusing the data-profile realizations where the seams are
shared (pool, sandbox client, workspace filesystem, session-tree base, bio keys,
local run authorizer) — the chat provider and model id are the SANDBOX agent's (see
`agent-model-selection`): the provider instance bound to the sandbox agent's resolved
model over the shared connection, also serving run synthesis and post-step
metadata/summary. Specific to the run engine:

- The embedding dependency SHALL be a real `EmbeddingProvider` instance constructed
  from the same cli embedding config the profile path uses.
- The run-level billing bracket SHALL be the harness's no-op `RunCharge`.
- The agent builder SHALL resolve each step's agent id against the harness sandbox
  agent catalog, threading the per-step build context (sandbox ref, write prefix,
  lineage collector, blocker holder, function-id/deadline accessors) into the
  catalog's agent deps; an agent id absent from the catalog SHALL fail the step with
  the known-id list.
- The step directory (`resolveStepDir`) SHALL resolve to the harness's
  `runs/{runId}/{stepId}` path convention under the analysis's workspace tree. The
  harness derives the write prefix of the agent from it, as the work directory
  `runs/{runId}/{stepId}/work`.
- The agent builder SHALL give the step agent the knowledge client as its template
  source, and the template of the step from the durable step input. Without a
  knowledge client, the agent of a template step has no `run_template`.
- The execute-analysis deps SHALL carry the knowledge client as the template source
  of the seed composition.
- The artifact registry SHALL be the provenance bus adapter (see
  `prov-harness-bridge`): registration emits `prov.file_written` /
  `prov.input_used` bus events feeding the analysis's signed tsprov document, and
  sync stays a local no-op. The adapter never touches harness-owned tables and never
  emits step lifecycle events.
- `ExecuteAnalysisDeps.emitProvenance` SHALL be realized as the bus mapping for all
  three lifecycle arms (`prov.run_started` / `prov.step_completed` /
  `prov.run_completed` with the system actor and pass-through timestamps — see
  `prov-harness-bridge`).
- No dependency SHALL be realized as a fake that fabricates success.

#### Scenario: Run deps resolve to their designated backends

- **WHEN** the runtime composes the sandbox-step and execute-analysis dep bundles
- **THEN** chat traffic targets the resolved model connection under the sandbox agent's model (the local proxy in `cliproxy` mode, the configured endpoint in `direct` mode), embedding traffic targets the configured embeddings endpoint, and everything else requires only the local Postgres and the Docker daemon

#### Scenario: Step agents come from the harness catalog

- **WHEN** a run step declares agent id `analyst` (a catalog id)
- **THEN** the built agent is the catalog's definition for that id, wired with the step's sandbox, write prefix, and lineage collector

#### Scenario: Unknown agent id fails visibly

- **WHEN** a step's agent id is not in the catalog (defense-in-depth — plan validation gates this upstream)
- **THEN** the step fails with an error naming the unknown id and the known ids, rather than running a fallback agent

#### Scenario: Registration feeds the signed document without failing the step

- **WHEN** a step's post-step pipeline registers its artifacts through the bus adapter
- **THEN** the file and used-input provenance events are emitted, the result reports the registered paths with their PROV QNames as external ids and zero failures, the local `cortex_artifacts` ledger write (owned by the harness around the seam) proceeds normally, and the step completes — its step activity arriving separately from the scheduler settlement

### Requirement: Local realizations for every conversation dependency

The composition MUST realize the dependency surface of the conversation agent
from deliberate local wiring. It MUST use again the shared realizations of the
pool, the embedding, the workspace filesystem, the session tree, the bio keys,
the authorizer, and the launcher. It MUST supply these values:

- the conversation provider and model, resolved under the `conversation` role, for
  the chat agent and its conversation sub-agents
- the utility provider and model, resolved under the `utility` role, for the ad
  hoc router of the harness
- a skills path that the config can override, with the release and development
  defaults and the pre-flight gate
- an empty local Chrome config
- the `run_inflexa` host tool, through the host-tool seam.

The utility role MUST use the same configured connection and the same credential
realization as the other roles. The CLI MUST NOT supply routing prompts,
candidate agent ids, or selection decisions.

#### Scenario: Conversation and utility deps resolve to their roles

- **WHEN** the runtime composes a conversation model distinct from utility
- **THEN** chat/sub-agent traffic uses conversation and ad hoc routing uses utility over the same configured connection

#### Scenario: Report preview degrades visibly, report building does not

- **WHEN** a report session previews its page under a runtime that binds no session-page publisher
- **THEN** the result carries the page path alone, and report iteration and recording still work

#### Scenario: A report preview under the server carries the URL of the page

- **WHEN** a report session previews its page under the runtime of the local server
- **THEN** the result carries the page path and the URL of the page on the local server, and report iteration and recording still work

#### Scenario: The conversation agent carries the inflexa CLI host tool

- **WHEN** runtime composes the conversation agent
- **THEN** `run_inflexa` is present through `hostTools`

### Requirement: The CLI realizes the workspace-root resolver

The system SHALL wire the harness's `resolveWorkspaceRoot` seam with a realization that maps an analysis id to `join(anchorPath, ".inflexa", "analyses", slug)` by reading the analysis row (slug, anchorId) and resolving the anchor's live path from the database — durable state, so a DBOS-recovered workflow on a fresh process resolves correctly. Every dep bundle that previously carried `sessionsBasePath` (sandbox client, workspace filesystem, composition, data-profile, and conversation deps in `src/modules/harness/runtime.ts`) SHALL receive this realization; no global base path remains in the wiring. The seam is `ResolveWorkspaceRoot = (resourceId: string) => Promise<string>`, and the realization SHALL derive the root off the event loop. Resolution failure for a live workflow SHALL surface per the harness seam contract (a rejected promise across DBOS step boundaries → the step fails durably). The `resolveStepDir` and `buildAgent` realizations of the sandbox-step deps SHALL await the seam, and give `Promise<string>` and `Promise<AgentDefinition>`.

The realization is injective among live rows by the `UNIQUE (anchor_id, slug)` constraint. That constraint alone does NOT make it injective across a deletion, because deleting a row frees its slug: injectivity across deletion is upheld by the delete flow retiring the workspace tree out of `analyses/` before the slug can be re-issued (see analysis-service).

The realization SHALL be memoized through `workspaceRootForAnalysisId` (see path-resolution), whose memo is process-local and starts empty. This preserves the seam's recovery contract while keeping an agent's file reads off the database.

#### Scenario: One tree across all consumers

- **WHEN** an analysis is staged, profiled, and run
- **THEN** the staged files, the sandbox bind-mount source, the post-step artifact writes, and workspace filesystem reads all resolve under `<anchorPath>/.inflexa/analyses/<slug>/…`

#### Scenario: Recovery resolves from the database

- **GIVEN** a run interrupted by a crash, and the anchor folder moved (marker intact, path reconciled) before restart
- **WHEN** DBOS recovery resumes the workflow in a fresh CLI process
- **THEN** the resolver derives the workspace root from the current anchor path and the run continues against the moved tree

#### Scenario: Deleted analysis fails resolution loudly

- **WHEN** the resolver is invoked for an analysis id whose row no longer exists
- **THEN** its promise rejects with an error that crosses the DBOS boundary, and the requesting step is recorded as failed

#### Scenario: A recreated analysis does not inherit a predecessor's root contents

- **GIVEN** an analysis was deleted and a new one created with the same name under the same anchor
- **WHEN** the resolver resolves the new analysis's root
- **THEN** the root is the same path, and it holds none of the deleted analysis's artifacts

### Requirement: The composition root realizes the tool-approval gateway

The embedded-runtime boot SHALL construct the harness ask gateway from the app
pool at the composition root, expose it on the runtime handle so surfaces can
answer and enumerate asks, and run the gateway's expiry sweep in the boot
chores that execute after the harness has initialized its state tables — so
pending asks orphaned by a prior process are expired before any new turn runs.

#### Scenario: The runtime handle carries the gateway

- **GIVEN** a booted harness runtime in the local server
- **WHEN** the ask routes of the local server list or answer an ask
- **THEN** the gateway is reachable from the runtime handle without constructing a second realization

#### Scenario: Orphaned asks are swept at boot

- **GIVEN** a prior process that died with a pending ask in the ledger
- **WHEN** the runtime boots
- **THEN** the sweep marks it expired before the first turn can run

### Requirement: Ephemeral configuration and workflow wiring are absent

The resolved CLI `ResourcePolicy` SHALL contain only per-step ceilings and the
machine budget. The CLI SHALL NOT project `harness.resourceLimits.ephemeral`,
build ephemeral workflow dependencies, or supply an ephemeral callable to the
harness composition. A stale on-disk ephemeral setting MAY be tolerated during
the upgrade window but SHALL have no runtime effect.

#### Scenario: Runtime composes ordinary resource policy

- **WHEN** the CLI resolves its harness configuration
- **THEN** the supplied policy has `perStep` and `budget` and no `ephemeral` field

#### Scenario: Workflow cohort has no ephemeral dependency

- **WHEN** the CLI constructs `CoreWorkflowDeps`
- **THEN** it supplies no ephemeral dependency bundle and registers no ephemeral workflow

### Requirement: Legacy ephemeral sweep remains a pre-launch migration

During the supported upgrade window, the CLI SHALL call the harness's
executor-scoped legacy ephemeral sweep after workflow registration and before
DBOS launch. The call exists only to cancel pending rows left by an older binary
and SHALL NOT imply an ephemeral tool, agent, resource policy, dependency
bundle, or workflow registration.

#### Scenario: Old pending row exists during upgrade

- **GIVEN** the local executor owns a pending legacy `ephemeral:*` DBOS row
- **WHEN** the new CLI reaches its pre-launch hook
- **THEN** it cancels the row before recovery and then launches without an ephemeral workflow registration

### Requirement: The CLI realizes the report page-asset lookup

The composition root MUST bind the asset lookup that `assembleCoreRuntime` accepts, in a release build alone. The lookup MUST map a manifest specifier onto the materialized file under the assets directory. The manifest that the harness exports MUST be the one source of that mapping, thus the composition restates no file name.

The lookup MUST throw for a specifier that the manifest does not carry. The preview tool wraps each call in a guard, and it turns a throw into its own typed outcome. Thus the throw is the protocol of the seam, and it is not a break of the rule that a failure rides the `Result` channel. The realization MUST carry the reason on the site.

A development build MUST bind nothing. A checkout holds the installation of the harness, thus the default lookup of the preview tool resolves each specifier there.

#### Scenario: A release build binds the materialized files

- **WHEN** a compiled binary composes the harness runtime after the content materializes
- **THEN** the composition binds a lookup that gives the path of each manifest entry under the assets directory

#### Scenario: The preview tool finds each asset in a compiled binary

- **WHEN** a report session renders a page in a compiled binary
- **THEN** the chart runtime and each font land beside the page, and the tool reports the page path

#### Scenario: An unknown specifier reaches the caller as a typed outcome

- **WHEN** the lookup receives a specifier that the manifest does not carry
- **THEN** it throws, and the preview tool gives back its write-failure outcome that names the cause

#### Scenario: A development build leaves the lookup unbound

- **WHEN** a development build composes the harness runtime
- **THEN** it passes no lookup, and the harness resolves each specifier against its own installation

### Requirement: The CLI realizes the eyes of a report session

The composition root MUST bind the eyes seam that `assembleCoreRuntime` accepts. The harness refuses every report-session spawn under a composition with no eyes, thus this binding is what makes the report path exist on this host.

The realization MUST start one container for one look. A standing sidecar cannot serve this host, because an anchor puts each workspace root in a different user folder and no fixed mount set covers them.

The mount MUST repeat the workspace root of the scope on both sides. The browser navigates a `file://` URL of the host tree, and the container holds its own filesystem. Thus a container path that differed would resolve nothing. The mount argument MUST come from the runtime descriptor, because the two runtimes diverge on it.

The container MUST publish its devtools port on the loopback interface alone. The browser reads the workspace of the user, and a port on every interface would serve that tree to the network.

The container MUST carry a shared-memory allowance that holds a full-page capture bitmap. The runtime default of 64 MiB refuses the capture of a tall page. The look then fails with a protocol error, although the page itself is sound.

The container MUST carry its own deadline, and that deadline MUST NOT depend on this process. A process can die between the acquire and the release, thus no release of a caller is the guarantee.

The realization MUST bound how many browsers run at one time. The page gate of the harness bounds one endpoint, and each look here names a new endpoint.

The browser image MUST be pinned by digest. A moved tag would change what a look runs against, and the infrastructure images of this host are pinned the same way.

An acquire that fails MUST remove what it started, and it MUST give its slot back. No lease exists to do either.

The realization MUST run on the container runtime that the boot pinned already. Thus one boot names one container engine.

#### Scenario: A spawn passes the eyes gate

- **WHEN** the composition root assembles the harness runtime
- **THEN** it binds an eyes seam, and a report-session spawn does not refuse with `no_browser`

#### Scenario: One look mounts the root of its own analysis

- **WHEN** the seam acquires a lease for a scope
- **THEN** the container mounts the workspace root of that scope at the identical path

#### Scenario: A lost release still ends the browser

- **WHEN** a lease is acquired and no release ever runs
- **THEN** the container ends at its own deadline

#### Scenario: The count bound holds a look until a release

- **WHEN** the bound number of browsers already run and a further look acquires
- **THEN** the acquire waits, and it proceeds after one release

#### Scenario: A failed acquire leaves nothing behind

- **WHEN** the container starts and the endpoint never answers
- **THEN** the acquire removes the container, it gives its slot back, and it throws

#### Scenario: The shared-memory allowance rides the run args

- **WHEN** the seam starts the container of one look
- **THEN** the run args carry the shared-memory size, and the size holds a full-page capture of a tall report page

### Requirement: The CLI realizes the session-page publisher

The runtime that the local server boots MUST bind the `makeSessionPagePublisher` seam that `assembleCoreRuntime` accepts. The realization MUST mint a page grant for the analysis of the scope and the thread of the call. It MUST mint into the grant store of the server process (refer to the `local-server` spec). The grant MUST carry the base URL of the local server, `http://127.0.0.1:<port>`, the token, and the expiry. Thus the `rendered` arm of `preview_report` carries the URL of the page beside its path, and a browser opens that URL through the page route.

The mint MUST give the grant in each case. One process mints and checks the token, thus no remote call can refuse it.

A runtime that no server holds MUST bind no publisher. The dev `run --plan` boots such a runtime. No route of that process serves a page, thus a grant would name a page that no route serves.

The composition MUST NOT bind `resolveReportPageUrl`. The eyes container holds the workspace root at the host path, and it opens the page through a `file://` URL. Also, the `Host` check of the server refuses a request from a container.

#### Scenario: A preview carries the URL of the page

- **WHEN** a report session renders a page under a runtime that the server booted
- **THEN** the `rendered` arm carries the page path and a granted access, whose URL names the local server and `/report-sessions/{analysisId}/{threadId}/index.html?t=`

#### Scenario: The URL of a preview opens the page

- **GIVEN** the URL that a preview gave
- **WHEN** a browser requests that URL within 900 s
- **THEN** the page route answers 200 with the page

#### Scenario: A runtime with no server binds no publisher

- **WHEN** the dev `run --plan` boots its own runtime
- **THEN** the composition binds no session-page publisher

#### Scenario: The eyes keep the file URL

- **WHEN** the composition root assembles the harness runtime
- **THEN** it binds no page-URL resolver, and a look opens the page through `file://`

### Requirement: The composition root binds the package-store seams

The composition root MUST bind the three package-store values of the
harness config. `libStorePath` names the store root. `farmSource` is
`{ kind: "per-analysis" }`, with a resolver that names `farms/<analysisId>`
and heals a missing farm as an empty one. `toolchainSource` is `"image"`,
because the published image owns conda and Node. The root MUST bind
`extendAnalysisFarm` to the composition linker, thus the `link_packages`
tool exists for every sandbox agent. The CLI wrapper of a link refusal MUST
append the remedy text that names `inflexa store add`, because the harness
error carries only the missing names.

The root MUST bind the farm inventory path, `farmLockFile`, as a function of
the analysis id: the `inflexa.lock` of `farms/<analysisId>`. The harness
resolves the path with the analysis id of the session of each read. One
runtime serves each analysis of the machine, thus a static path would give
each analysis the package inventory of one farm.

#### Scenario: The farm resolves per analysis

- **GIVEN** two analyses with two farms
- **WHEN** each starts a sandbox
- **THEN** each sandbox mounts its own farm at `/mnt/libs/farm`

#### Scenario: The package inventory follows the analysis of the session

- **GIVEN** one runtime and two analyses whose farms hold different packages
- **WHEN** a sandbox agent of each analysis lists the available packages
- **THEN** each answer reads the `inflexa.lock` of the farm of its own analysis

#### Scenario: The refusal carries the CLI remedy

- **GIVEN** a link request for a package that the pool does not hold
- **WHEN** the refusal reaches the user surface
- **THEN** the text names `inflexa store add <name>` as the retry

### Requirement: The composition boots the embedded harness runtime once

The system MUST give a composition module that boots the embedded harness
runtime and uses it again for the remainder of the process. Two processes MUST
boot it:

- the local server, at its start, after it binds its port
- the dev `inflexa run --plan`, before its launch.

Another process MUST NOT boot the runtime. The TUI and each instance command reach
the runtime of the local server through its HTTP API.

The boot MUST carry no analysis. One runtime serves each analysis of the
machine. Thus each seam whose value depends on the analysis MUST resolve it from
the session of each call, never from a value fixed at boot.

The boot MUST do these steps in this order:

1. Make sure that Postgres is ready.
2. Take the machine-wide runtime lock.
3. Register the durable workflows with fully realized deps: sandbox-step before
   execute-analysis, and the data-profile and sandbox-hygiene scheduled
   workflows.
4. Run the pre-launch migration and hooks.
5. Launch DBOS.

The boot MUST register no ephemeral execution workflow. The boot MUST bind no
listener for sandbox callbacks, because the harness polls each sandbox and the
sandbox initiates nothing. A boot that finds the runtime lock held by a
different live process MUST fail with an error that names the holder pid, and
it MUST launch nothing. A second boot request in the same process MUST return
the singleton with no second registration and no second launch.

#### Scenario: First trigger boots the runtime

- **WHEN** the start of the local server first requests the runtime
- **THEN** Postgres is ready, the non-ephemeral workflow cohort is registered, the legacy pre-launch migration and hooks run, and DBOS launches, in that order
- **AND** no listener for sandbox callbacks is bound

#### Scenario: Subsequent triggers reuse the runtime

- **WHEN** a second boot is requested in the same process
- **THEN** no second registration and no second launch occur

#### Scenario: Unavailable Postgres blocks boot with actionable guidance

- **WHEN** the runtime boot cannot reach a ready Postgres
- **THEN** the boot fails with an actionable message, and DBOS is not launched

#### Scenario: One registration cohort

- **WHEN** recovery resumes a supported in-flight workflow
- **THEN** its registered name exists in the one pre-launch cohort

#### Scenario: A second runtime on the machine is refused

- **GIVEN** the local server holds the runtime
- **WHEN** `inflexa run --plan` boots a runtime
- **THEN** the boot fails with an error that names the pid of the local server, and DBOS is not launched

### Requirement: The sandbox reaper and the notification sweep register at boot

The runtime boot MUST register the sandbox reaper and the notification sweep of
the harness before the DBOS launch. The two scheduled workflows MUST use the same
pool and sandbox client as the workflow deps. The reaper removes the containers
that a killed host left behind. The boot MUST register no liveness watchdog. Each
exec of the harness probes the liveness of its own sandbox, thus a dead sandbox
fails its step before the step deadline.

#### Scenario: Killed host's containers are reaped

- **WHEN** the cli process is killed mid-run and a later boot brings the runtime up
- **THEN** the reaper removes the sandbox containers that the dead process left behind, and they do not accumulate

#### Scenario: No watchdog registers

- **WHEN** the runtime boots
- **THEN** it registers the reaper and the notification sweep, and it registers no watchdog

### Requirement: The CLI binds reference downloads

The CLI harness composition MUST bind the download options of the harness with the configured reference store and the hosts of `refs.autoApproveHosts`. Thus the conversation agent and each step agent get the `download_ref` tool.

#### Scenario: The agents can download

- **WHEN** the server boots the harness runtime
- **THEN** the conversation agent and the step agents have `download_ref`, and a download writes into the configured reference store

### Requirement: The CLI realizes the catalogs of the harness

The composition MUST give the harness one `AgentCatalogs`, which gives the one file catalog of the install for each owner. The install has one library, the personal library of its person. The policy of the catalog MUST let the agent change the customization.

#### Scenario: A chat writes a skill

- **WHEN** the chat agent writes a skill and attaches it to the analyst through the customization tools
- **THEN** the skill directory and the attachment are in the files of `~/.config/inflexa`

### Requirement: The CLI binds a catalog editor over the files

The composition MUST bind a `CatalogEditor` over the files of `~/.config/inflexa`. The editor and the customization routes MUST use one `CustomizationService`, which the server makes. Thus the editor sees the MCP start failures of the runtime. The editor MUST give only the target `user`. A write keeps a file with gaps as a draft, and a publish refuses a draft with gaps.

The install has one library. Thus a copy MUST be a clone of an agent under a new id, as `inflexa agent clone` makes. The copy of a skill or a template, and a copy under the same id, MUST give a refusal.

#### Scenario: The editor gives one target

- **WHEN** the harness asks the editor for the targets of the person
- **THEN** the editor gives only `user`

#### Scenario: A copy of an agent

- **WHEN** the chat agent imports the agent `analyst` from the library `user` under the id `lab-analyst`
- **THEN** the file `lab-analyst.md` holds a clone of `analyst`

### Requirement: An import of the chat agent reads a path of the host

The composition MUST give the harness a reader of a path of the host (`HostItemReader`). The reader MUST take an absolute path or a path under `~`. It MUST read the folder of a skill or a template, or the file of an agent, inside the limits of an item. It MUST refuse a link. Thus `import_customization` reads the same paths as `inflexa skill import` and `inflexa agent import`, with an ask, and `inflexa skill find` and `inflexa agent find` stay `auto`.

#### Scenario: A skill of Claude Code

- **WHEN** the chat agent imports the host path `~/.claude/skills/qc`
- **THEN** the call asks with each file and its hash, and the skill goes into the personal library

### Requirement: The CLI permits a local MCP server

The composition MUST give the harness the MCP option `stdio: "allow"`, because a local install runs the MCP servers of its own person.

#### Scenario: A local server starts

- **WHEN** an agent attaches a `stdio` MCP server of the config
- **THEN** the harness starts its process

### Requirement: The CLI imports through the shared pipeline of the harness

Each import of a skill, a template, or an agent file MUST give the files to the shared import pipeline of the harness. It MUST obey the limits of the pipeline. The CLI MUST keep only the read of the directory, the fetch, the confinement to the workspace, and the refusal of a link. The CLI MUST NOT hold a second parse of an agent file or of a skill frontmatter.

#### Scenario: A skill with too many files

- **WHEN** `inflexa skill import` reads a skill directory with more files than the limit of the pipeline
- **THEN** the import fails with the refusal of the pipeline, and it writes no file


### Requirement: An HTTP MCP server of the config names its auth

An HTTP MCP server entry of the config MUST hold `auth`: `oauth`, `headers`, or `none`, the same values as the `McpServerAuth` of the harness. Each write of an entry MUST write the field: `inflexa mcp add`, an import, an install, and the editor. An entry that an earlier version wrote names no auth, thus the parse MUST give it `headers` when it has headers, else `none`.

#### Scenario: An HTTP server with a header

- **WHEN** `inflexa mcp add lims --url https://lims.example/mcp --header "authorization=Bearer ${cred:lims}"` runs
- **THEN** the config entry of `lims` holds `auth: "headers"`

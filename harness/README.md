# @inflexa-ai/harness

`@inflexa-ai/harness` is the host-agnostic agent harness — the agent loop on the AI SDK, durable workflows, the sandbox submit and poll protocol, and the provider interfaces. It is a **library, not a server**: it ships everything that does not depend on a particular host, and an embedder supplies the composition root, transport, and any non-local seam realizations.

## Run locally

Requirements:

- Node.js `>=24` (the runtime; Bun is used only to run tests)
- Postgres with pgvector (app tables + durable workflow state)
- a sandbox backend, selected by `SANDBOX_BACKEND` (`docker` | `k8s`)
- a package store, plus a `farmSource` that names where the package farm of an analysis comes from
- a chat/embedding provider — Anthropic, or any OpenAI-compatible endpoint

```bash
npm install @inflexa-ai/harness   # or add file:../harness from an in-repo embedder

tsc -p tsconfig.json              # build: emit dist/ from src/ (also `npm run build`)
bun test                          # run the test suite
```

The runtime image bakes no R or Python package, so the packages arrive from a host **package store** that the backend mounts read-only at `/mnt/libs`. `farmSource` is a **required** backend config field, and it has two kinds: `fixed` names one farm for every analysis (the managed shape), and `per-analysis` supplies a resolver of the embedder. `ExtendAnalysisFarm` is the optional link seam behind the `link_packages` tool. The harness composes no farm and installs nothing — the embedder owns the store — and the harness names the missing packages but no host command, because a managed deployment holds no `inflexa` binary.

The package emits `dist/` from `src/` and publishes only `dist`. Most configuration arrives through dependency objects passed to the composition point — the LLM backend, for instance, is a fully injected provider config (endpoint/key/model or a `LanguageModel` instance), not read from env; helper modules read conventional env vars (`DB_PG_*`, sandbox limits) — see `CONTEXT.md` and the specs for the catalog.

## Public surface

Import the curated, embedder-facing surface from the package root. Every deep subpath (`@inflexa-ai/harness/...`) stays importable for advanced wiring; the barrel is additive.

```ts
import {
    assembleCoreRuntime,            // host-neutral composition point
    createConversationAgent,
    createConfiguredAiSdkProvider,  // ChatProvider — Anthropic, OpenAI, or an OpenAI-compatible endpoint
    createEmbeddingProvider,
    createLocalRunAuthorizer,       // RunAuthorizer    seam (local default)
    createNoopRunCharge,            // RunCharge        seam
    createNoopUsageRecorder,        // UsageRecorder    seam
    createNoopArtifactRegistry,     // ArtifactRegistry seam
    createDbosRunLauncher,          // shared RunLauncher
    createConsoleLogger,            // Logger — writes to console
    createNoopLogger,               // Logger — discards (the fallback when none is wired)
    defaultErrorFields,             // the shipped `Logger.errorFields` mapping
    defineTool,
    makeLocalAuth,
} from "@inflexa-ai/harness";
```

No embedder drives the agent loop. A host opens a chat turn with the `open` of `CoreRuntime.chatTurns`, and it reads the frames of the turn with `read`. The harness runs the turn as a durable workflow, and it makes the model, the usage recorder, and the approval binding of the turn from its runtime. A test of an embedder gets a scripted model (`scriptedModel`) and the chat turns of a runtime with no workflow engine (`inProcessChatTurns`) from the test kit `@inflexa-ai/harness/testing`.

A failure that a person or time can repair pauses a turn or a run, and the work does not fail. Examples are a billing refusal of the host, an outage of the provider or of a service of the host, and a missing credential. A data profile pauses for an outage only. A host lists the active work of an analysis with `CoreRuntime.work`. It stops a work in each state, and it resumes or holds paused work.

`assembleCoreRuntime` is the single composition point: it registers the durable workflows and builds the conversation agent over them. The harness declares **four capability seams** an embedder wires — `RunAuthorizer`, `ArtifactRegistry`, `RunCharge`, `UsageRecorder` — plus the **shared `RunLauncher`** (one host-neutral realization, `createDbosRunLauncher`). Local, dependency-free realizations of all four ship from the barrel; an embedder constructs them (or its own) and passes them in. The harness only ever sees the interface. Optional hooks go into the component that uses their values: `resolveRequestHeaders` into each provider, and `resolveSandboxLabels` into the sandbox client config. `resolveReadVolume` goes into `assembleCoreRuntime`: it gives a sandbox pod a volume of the host for its read-only files. `confirmStart` goes there too: it can end the start of a sandbox pod while the harness waits for it. `confirmAccess` goes there too: it confirms the access of each sandbox command, before it starts and while it runs. `syncSessionFile` goes there too: it receives each file that a chat thread or a report session writes outside a run.

## Logging

The harness names no logging library. It logs through a `Logger` you supply, so the destination, format, and verbosity stay yours:

```ts
export interface Logger {
    debug(msg: string, fields?: LogFields): void;
    info(msg: string, fields?: LogFields): void;
    warn(msg: string, fields?: LogFields): void;
    error(msg: string, fields?: LogFields): void;
    with(fields: LogFields): Logger;        // bind context onto every record (slog's `With`)
    named(name: string): Logger;            // bind a namespace, rendered as a `[a.b]` message prefix
    errorFields(err: unknown): LogFields;   // normalize a thrown value; `defaultErrorFields` is the shipped mapping
}
```

Pass `createConsoleLogger()` if you have no logging infrastructure. Wire nothing and the harness falls back to `createNoopLogger()` — it never falls back to `console`, because a host whose UI owns stdout (an alternate-screen TUI, say) discards console output, and a diagnostic written to a discarded stream is worse than no diagnostic at all.

`errorFields` is on the interface, not a helper we own, so your realization can defer to your sink's native error handling rather than a shape we imposed.

**Migrating from a version that took a `pino.Logger`** — `bootHarness` and the deps bags now take this interface. pino is object-first where this is message-first, so pass an adapter:

```ts
import type { LogFields, Logger } from "@inflexa-ai/harness";
import type pino from "pino";

function pinoAsHarnessLogger(p: pino.Logger, names: readonly string[] = []): Logger {
    const prefixed = (msg: string): string => (names.length > 0 ? `[${names.join(".")}] ${msg}` : msg);
    const emit =
        (level: "debug" | "info" | "warn" | "error") =>
        (msg: string, fields?: LogFields): void => {
            p[level](fields ?? {}, prefixed(msg));
        };
    return {
        debug: emit("debug"),
        info: emit("info"),
        warn: emit("warn"),
        error: emit("error"),
        with: (fields) => pinoAsHarnessLogger(p.child(fields), names),
        named: (name) => pinoAsHarnessLogger(p, [...names, name]),
        errorFields: (err) => ({ err }), // let pino's own `err` serializer render it
    };
}
```

## How it executes

A chat turn is a **durable workflow**. The harness stores the opening, each round, and the outcome of the turn, and a recovery continues a turn from its checkpoints. The harness ships no HTTP layer, thus the host owns the route. Compute-heavy work runs as durable workflows too — `executeAnalysis` starts a child workflow per plan step once its dependencies have completed, and each step drives a sandbox agent inside a container. The same `runLoop` primitive runs in each workflow, and each model call and each tool call is a durable step.

The sandbox protocol is submit-then-poll, which lets a long run survive a host restart. Each exec runs inside one durable step: the host submits the command with `POST /exec`, and then it polls `GET /exec/{execId}?since={cursor}` until the result. A recovered step submits the same exec id again, and the sandbox gives the existing record, thus the command does not run again. The sandbox initiates nothing and has no egress, and confinement keeps each other peer away from its exec port. Refer to the [`harness-sandbox-exec`](./openspec/specs/harness-sandbox-exec/) spec. A consumer holds a sandbox through a lease: the step agent acquires a size with `acquire_sandbox`, and the lease, a durable object, owns the machine: its start, its idle removal, and its teardown. Refer to the [`sandbox-leases`](./openspec/specs/sandbox-leases/) spec.

## Further reading

- [`CONTEXT.md`](./CONTEXT.md) — domain glossary and load-bearing patterns
- [`openspec/specs/`](./openspec/specs/) — feature specs and the source of truth for architectural decisions
- [`CLAUDE.md`](./CLAUDE.md) — working conventions, public-interface map, and the seam/session model

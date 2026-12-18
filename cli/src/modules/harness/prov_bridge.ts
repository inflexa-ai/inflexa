import { okAsync, ResultAsync } from "neverthrow";
import type {
    ArtifactRegistrationInput,
    ArtifactRegistry,
    ExternalRegistrationResult,
    GateFailure,
    NoticeFailure,
    ProvenanceExport,
    ProvenanceSeam,
    RunProvenanceEvent,
    SessionProvenanceEvent,
} from "@inflexa-ai/harness";

import { getVerifiedAnalysisProvenance, provModel } from "../prov/document.ts";
import { Bus } from "../../lib/bus.ts";
import { getLogger } from "../../lib/log.ts";
import type {
    ProvActor,
    ProvCallRef,
    ProvCommandInputRef,
    ProvCommandRef,
    ProvFileKey,
    ProvFileRef,
    ProvModelId,
    ProvRepositoryCloneRef,
    ProvScriptRunRef,
    ProvSessionRef,
    ProvStepOutcome,
    ProvStepRef,
    ProvUsedInputRef,
} from "../../types/prov.ts";
import { currentUserActor, systemActor } from "../prov/actor.ts";
import { flushProvenanceAsync } from "../prov/prov.ts";
import { buildAttestation } from "../prov/verify.ts";
import { messageOf } from "../../lib/cause.ts";

// The cli↔harness provenance bridge: the whole `ProvenanceSeam` over ONE signed analysis document.
// The run emit and the artifact registry translate execution facts into `prov.*` bus events, the
// session emit does the same for each act of a session, and the document read gives the recorded
// bytes back for the page of a preview. The recorder (`modules/prov/prov.ts`) subscribes to those
// events and appends to the in-memory tsprov document.
//
// The four halves share a file because they share a subject: the read hands out exactly what the
// emits recorded, thus a change of the record family meets its reader in the same place. The run
// bridge (`run_bridge.ts`) stays apart for the opposite reason — a lossy presentation channel and a
// signed hash chain answer to different masters, and one file would invite one payload.
//
// This module is the ONLY place a run-engine artifact/input observation crosses into the cli's
// provenance vocabulary. The registry reads no store at all: it only emits bus events, so it
// satisfies the `ArtifactRegistry` seam's "MUST NOT touch cortex_artifacts" contract by construction
// — the harness owns that local-ledger write AROUND this seam, and writes the returned `externalId`
// back onto its row itself. The one store read in this file is the document read at the bottom,
// which reaches the cli's OWN analyses table and never the harness ledger.
//
// The step-lifecycle split: this adapter emits COMMAND, FILE, and USED-INPUT events — the finer-grained
// command lineage plus per-file generations and per-input reads. Step activities (`prov.step_completed`)
// come from the harness's scheduler settlement via `createRunProvenanceEmitter` below — registration is
// skipped entirely for a step with an empty reconciled manifest and never reached by a failed step, so
// it is NOT the site that observes every executed step.
//
// Producer grouping: the manifest entries are partitioned by their collector record's
// `producer` OBJECT reference (mirroring the reference implementation's per-execution grouping) into
// command/file-tool groups, with entries that have no record forming the LEAF bucket. The partition is
// exclusive by construction — a single record lookup decides each entry's bucket — which keeps a file
// from ever accruing two generation authorities. Each COMMAND group emits one `prov.command_executed`
// followed by its `prov.file_written` events with `generation: "command"`; a FILE-TOOL group emits
// `prov.file_written` with `generation: "call"` and the call ref (invocation id + tool) — the kernel
// mints the deterministic call activity from it, so no pseudo-command event exists; leaf files emit
// `generation: "step"`. The bucket decision rides the file event and the recorder never infers it
// across events. Files, command-scoped inputs, and command activities all originate here; step
// lifecycle stays at the scheduler.

// A collector record (`getRecords()` element), its `producer` object (the grouping key), and its
// per-command `inputs` — derived off the already-imported `ArtifactRegistrationInput` because the
// harness barrel does not re-export `ProvenanceRecord`/`Producer`/`InputRef`. Deriving pins the bridge
// to the exact seam shape without reaching for a fragile deep-subpath import.
type CollectorRecord = ReturnType<ArtifactRegistrationInput["collector"]["getRecords"]>[number];
type CollectorProducer = CollectorRecord["producer"];
type CollectorInputRef = CollectorRecord["inputs"][number];
type ManifestEntry = ArtifactRegistrationInput["artifacts"][number];

/**
 * Strip the container mount prefix `/{resourceId}/` off a collector-recorded path, yielding its
 * analysis-relative form; a path not under that mount (already analysis-rooted, or otherwise) passes
 * through unchanged. Container reads and the recorded script line all arrive mount-absolute, so this is
 * the single normalization every path crosses before it seeds — or resolves against — a file QName.
 */
function stripContainerPrefix(path: string, resourceId: string): string {
    const prefix = `/${resourceId}/`;
    return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

/**
 * The path of a read in the file-QName space of the analysis that produced the file: a read of the own analysis and
 * a read of another analysis (`/{analysisId}/runs/...`) drop the mount of that analysis, thus the read keys the entity
 * that the producer recorded. A project read keeps its canonical `/project/{sourceId}/...`, thus two analyses that
 * read one project file key one entity.
 */
function readPath(ref: CollectorInputRef, resourceId: string): string {
    return stripContainerPrefix(ref.path, ref.analysisId ?? resourceId);
}

/**
 * Scope a collector-recorded script path into the analysis-scoped file-QName space the group's outputs
 * live in, so the document builder can resolve it against an already-registered output/input entity.
 * `inferScriptPath` (harness collector) records whatever token the command line carried — a
 * container-absolute `/{resourceId}/…`, an already analysis-rooted `runs/…`/`data/…`, or (the common
 * case, since the sandbox cwd is the step write dir) a step-relative `scripts/foo.py`. Strip the
 * container prefix, then prefix a step-relative remainder with `runs/{runId}/{stepId}/`; a path already
 * rooted at a resource-tree dir passes through. Need not be exhaustive: an unresolvable result simply
 * fails to match in the builder, which skips it rather than minting a dangling entity.
 */
function scopeScriptPath(scriptPath: string, resourceId: string, runId: string, stepId: string): string {
    const stripped = stripContainerPrefix(scriptPath, resourceId);
    const analysisRooted = stripped.startsWith("runs/") || stripped.startsWith("data/") || stripped.startsWith("dataprofile/");
    return analysisRooted ? stripped : `runs/${runId}/${stepId}/${stripped}`;
}

type InputRef<S extends ProvCommandInputRef["source"]> = { path: string; hash: string; source: S; fileId?: string };

/**
 * One attested-input reference of the shared file-QName space, for the command-scoped reads and for the step-level
 * `prov.input_used` event. The `fileId` key is absent until a staged-input file id resolved, because the reference
 * becomes a record of the signed document and an `undefined` key must not enter it.
 */
function inputRef<S extends ProvCommandInputRef["source"]>(path: string, hash: string, source: S, fileId: string | undefined): InputRef<S> {
    const ref: InputRef<S> = { path, hash, source };
    if (fileId !== undefined) ref.fileId = fileId;
    return ref;
}

/**
 * Map one command's per-command reads to command-scoped {@link ProvCommandInputRef}s in the shared
 * file-QName space. `input`/`artifact` reads pass through with their `/{resourceId}/`
 * mount prefix stripped to analysis-relative; a hash-less such ref is SKIPPED silently — it is attested
 * upstream and the step-level `prov.input_used` loop is the site that reports it in `failed`, so failing
 * it here too would double-count. An `"own"`-source read is the step's OWN prior output — the
 * intra-step chain signal the step-level registry drops as noise: it is stripped to its analysis-scoped
 * `runs/{runId}/{stepId}/…` form and included as `source: "own"` ONLY when that path names a file THIS
 * registration produces. The edge is keyed on the SURVIVING output hash (`producedHashByPath`), NOT the
 * read's own `ref.hash`: the collector is last-write-wins per path, so a self-read recorded against an
 * earlier revision of the file (or with no hash at all — `fillInputHashesFromDisk` skips own
 * reads) would otherwise point its `used` edge at a `(path, hash)` entity this registration never
 * registers. Resolving to the registered hash makes the edge land on a real entity by construction; a
 * read of a written-then-deleted phantom (path absent from the map) is dropped. Deduped by
 * `(path, hash)` so a repeated open or a script re-read collapses to one edge.
 */
function toCommandInputs(
    reads: readonly CollectorInputRef[],
    resourceId: string,
    producedHashByPath: ReadonlyMap<string, string>,
    versionKeys: ReadonlySet<string>,
): ProvCommandInputRef[] {
    const seen = new Set<string>();
    const inputs: ProvCommandInputRef[] = [];
    for (const ref of reads) {
        const path = readPath(ref, resourceId);
        if (ref.source === "own") {
            // A read of an earlier version that a file tool wrote keys on that version: the collector gave the read
            // the hash of the version on disk when the command ran. Each other self-read keys on the entity THIS
            // registration will register (surviving output hash), not the replay/rewrite-fragile read-time hash.
            const producedHash = ref.hash !== "" && versionKeys.has(`${path}|${ref.hash}`) ? ref.hash : producedHashByPath.get(path);
            if (producedHash === undefined) continue;
            const dedupKey = `${path}|${producedHash}`;
            if (seen.has(dedupKey)) continue;
            seen.add(dedupKey);
            inputs.push(inputRef(path, producedHash, "own", ref.fileId));
            continue;
        }
        const dedupKey = `${path}|${ref.hash}`;
        if (!ref.hash || seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        inputs.push(inputRef(path, ref.hash, ref.source, ref.fileId));
    }
    return inputs;
}

// A record without a duration leaves the key out of the ref, which the harness type (a required field) does not show.
function setDuration(ref: ProvCommandRef, producer: { readonly durationMs?: number }): void {
    if (producer.durationMs !== undefined) ref.durationMs = producer.durationMs;
}

/**
 * Build the {@link ProvCommandRef} for one COMMAND producer group: the full execution facts
 * (`command`/`args`/`exitCode`/`durationMs`), the scoped `scriptPath`, the group's analysis-scoped
 * `(path, hash)` outputs, and its command-scoped inputs. A file-tool producer group never reaches
 * this — it emits `prov.file_written` with `generation: "call"` instead of a command event. The
 * producer's observation `timestamp` is NEVER forwarded — it is re-minted on every DBOS replay and
 * would poison the document's replay-idempotency if it leaked into an identifier or formal position.
 */
function toCommandRef(
    producer: Extract<CollectorProducer, { type: "command" }>,
    record: CollectorRecord,
    outputs: ProvFileKey[],
    resourceId: string,
    runId: string,
    stepId: string,
    producedHashByPath: ReadonlyMap<string, string>,
    versionKeys: ReadonlySet<string>,
): ProvCommandRef {
    const scriptPath = record.scriptPath !== null ? scopeScriptPath(record.scriptPath, resourceId, runId, stepId) : undefined;
    const ref: ProvCommandRef = {
        kind: "command",
        command: producer.command,
        exitCode: producer.exitCode,
        outputs,
        inputs: toCommandInputs(record.inputs, resourceId, producedHashByPath, versionKeys),
    };
    if (producer.args !== undefined) ref.args = producer.args;
    setDuration(ref, producer);
    if (scriptPath !== undefined) ref.scriptPath = scriptPath;
    return ref;
}

/** The call ref of a file-tool write, with the facts of the render when the write is a rendered template script. */
function callOf(producer: Extract<CollectorProducer, { type: "file_tool" }>): ProvCallRef {
    const call: ProvCallRef = { invocationId: producer.invocationId, tool: producer.tool };
    if (producer.template !== undefined) call.template = producer.template;
    return call;
}

/**
 * The bus-adapter {@link ArtifactRegistry} — translates one step's registration into, per COMMAND
 * producer group, one `prov.command_executed` followed by that group's `prov.file_written` events
 * (`generation: "command"`); per FILE-TOOL producer group, `prov.file_written` events with
 * `generation: "call"` carrying `{ invocationId, tool }`; then the leaf bucket's
 * `prov.file_written` events (`generation: "step"`), then one `prov.input_used` per tracked
 * non-`"own"` read. It returns the deterministic file QNames so the harness can
 * cross-reference its local ledger into the signed document, and does NOT emit
 * `prov.step_completed` (see the module note on the split and the producer grouping).
 *
 * `model` is the id of the model driving the step agent — resolved ONCE at boot (composition), so
 * stamping the construction-time id on every `prov.command_executed` and `prov.file_written` is
 * exactly "the model this run's steps ran on". It rides the event so the recorder never infers it
 * across events; when the agents split (chat/decision/synthesis), this constructor takes the step
 * agent's own id with no event-shape change.
 *
 * Three seam-contract facts shape the behavior:
 *
 *  1. The harness's post-step pipeline fails a step ONLY when `failedCount > 0`
 *     (`execution/post-step-pipeline.ts`). So a hash-less entry OR a hash-less input ref reported in
 *     `failed` will fail the step — which is intended (fail-fast attestation), because reconcile
 *     rehashes surviving entries and `fillInputHashesFromDisk` drops unattestable inputs (throwing
 *     only on real stat/hash/DB faults), guaranteeing every surviving tracked input carries a
 *     content hash; a missing hash past that boundary is an upstream defect that must surface.
 *  2. The harness writes each `registered[].externalId` back onto its `cortex_artifacts` row keyed
 *     by `registered[].path`, and it only matches rows it upserted under the analysis-scoped path
 *     `runs/{runId}/{stepId}/…` (`execution/artifact-registration.ts`). The manifest entries arrive
 *     STEP-relative (`output/results.csv`), so `path` is prefixed to that analysis-scoped form here —
 *     otherwise the write-back silently no-ops and two steps writing the same relative path would
 *     collide onto one file entity. The same analysis-scoped path seeds the file QName, so the
 *     event, the QName, and the write-back key are one string. Inputs are READS, not registered
 *     artifacts — they carry no `externalId` and never enter `registered`.
 *  3. Tracked input refs (`getTrackedInputs()`) and record inputs carry container-absolute paths
 *     (`/{resourceId}/…`). The step's own outputs re-surface as `source: "own"` — skipped by the
 *     step-level registry (mirroring `fillInputHashesFromDisk`'s reconcile-time skip) but RESOLVED to a
 *     command-scoped `source: "own"` input; the rest strip the mount prefix to analysis-relative — a
 *     `source: "artifact"` read then keys onto the SAME file QName the producing run emitted, chaining
 *     lineage across runs for free.
 */
export function createBusArtifactRegistry(model: ProvModelId): ArtifactRegistry {
    const registerOnBus = (input: ArtifactRegistrationInput): ExternalRegistrationResult => {
        // One actor stamp for the whole step — `systemActor()` is pure over pkg version + build
        // commit, so a single value across the step's events is identical to re-reading per event.
        const actor = systemActor();
        const step: ProvStepRef = { runId: input.runId, stepId: input.stepId };
        // Manifest entries + collector output records both key on the STEP-relative path; scope to the
        // analysis-scoped form for the event, the QName seed, and the ledger write-back key (fact #2).
        const scopePath = (relativePath: string): string => `runs/${input.runId}/${input.stepId}/${relativePath}`;

        // The collector keys its records by STEP-relative output path — the same shape the manifest
        // entry arrives in — so the record lookup happens on the raw `entry.path`, before scoping.
        const recordByPath = new Map<string, CollectorRecord>();
        for (const rec of input.collector.getRecords()) recordByPath.set(rec.outputPath, rec);

        // The analysis-scoped path → surviving content hash of every file entity this registration
        // WILL register — the map an intra-step `"own"` self-read resolves against,
        // keying its `used` edge onto the hash actually registered rather than the read's own. Hash-
        // less entries are excluded: they fail below and never register an entity, so a read of one
        // finds no key and is dropped rather than dangling.
        const producedHashByPath = new Map<string, string>();
        for (const entry of input.artifacts) if (entry.hash) producedHashByPath.set(scopePath(entry.path), entry.hash);

        // Each earlier version of a step file that a file tool wrote is its own `(path, hash)` entity, generated by its
        // own call, for example a rendered script that the agent edited after a run. A command that read the file
        // before the later write uses that version. A version with the bytes of the final file is the final entity.
        const versionKeys = new Set<string>();
        for (const version of input.collector.getSupersededRecords()) {
            if (version.producer.type !== "file_tool") continue;
            const file: ProvFileRef = { path: scopePath(version.outputPath), hash: version.outputHash, size: version.outputSize, producer: "file_tool" };
            if (producedHashByPath.get(file.path) === file.hash || versionKeys.has(`${file.path}|${file.hash}`)) continue;
            Bus.emit("inflexa", {
                type: "prov.file_written",
                analysisId: input.resourceId,
                actor,
                model,
                file,
                generation: "call",
                call: callOf(version.producer),
                step,
            });
            versionKeys.add(`${file.path}|${file.hash}`);
        }

        // Partition: one lookup per entry buckets it by its record's `producer` OBJECT, or
        // into the leaf bucket when it has no record. Exclusive by construction — this single get()
        // decides — so a file can never land in both a command group and the leaf bucket (which would
        // write two `wasGeneratedBy` edges for one entity). Insertion order is preserved for emission.
        const groups = new Map<CollectorProducer, { record: CollectorRecord; entries: ManifestEntry[] }>();
        const leaves: ManifestEntry[] = [];
        for (const entry of input.artifacts) {
            const rec = recordByPath.get(entry.path);
            if (rec === undefined) {
                leaves.push(entry);
                continue;
            }
            const group = groups.get(rec.producer);
            if (group !== undefined) group.entries.push(entry);
            else groups.set(rec.producer, { record: rec, entries: [entry] });
        }

        const registered: ExternalRegistrationResult["registered"] = [];
        const failed: ExternalRegistrationResult["failed"] = [];

        // Attest one manifest entry to a `ProvFileRef`, or record a fail-fast rejection and return
        // null. Reconcile rehashes every surviving entry from disk, so a missing/empty hash past that
        // point is an attestation-invariant violation, not a routine case. The producer joins from the
        // entry's record; a leaf (no record) falls back to "command" — an observed sandbox write with
        // no in-process producer record (inotify-only observation) is by construction a command effect.
        const attest = (entry: ManifestEntry): ProvFileRef | null => {
            const path = scopePath(entry.path);
            if (!entry.hash) {
                failed.push({ path, error: `missing content hash for ${path} — reconcile guarantees one, so its absence is an upstream defect` });
                return null;
            }
            return { path, hash: entry.hash, size: entry.size, producer: recordByPath.get(entry.path)?.producer.type ?? "command" };
        };

        // Per producer group, in declaration-before-reference order. A COMMAND group emits one
        // `prov.command_executed`, then its `prov.file_written` events flagged `generation:
        // "command"` — their generation edge is the command activity's. A FILE-TOOL group emits
        // only `prov.file_written` with `generation: "call"`: the kernel mints the deterministic
        // call activity from `(step, invocationId)`, so no command event exists for it.
        for (const { record, entries } of groups.values()) {
            const files: ProvFileRef[] = [];
            for (const entry of entries) {
                const file = attest(entry);
                if (file !== null) files.push(file);
            }
            // A group whose every output failed attestation has no entity to anchor a generation
            // edge — skip it rather than mint a zero-output activity.
            if (files.length === 0) continue;

            const producer = record.producer;
            if (producer.type === "file_tool") {
                const call = callOf(producer);
                for (const file of files) {
                    Bus.emit("inflexa", { type: "prov.file_written", analysisId: input.resourceId, actor, model, file, generation: "call", call, step });
                    registered.push({ path: file.path, externalId: provModel.fileQName(file) });
                }
                continue;
            }

            const outputs: ProvFileKey[] = files.map((f) => ({ path: f.path, hash: f.hash }));
            const command = toCommandRef(producer, record, outputs, input.resourceId, input.runId, input.stepId, producedHashByPath, versionKeys);
            Bus.emit("inflexa", { type: "prov.command_executed", analysisId: input.resourceId, actor, step, command, model });
            for (const file of files) {
                Bus.emit("inflexa", { type: "prov.file_written", analysisId: input.resourceId, actor, model, file, generation: "command", step });
                registered.push({ path: file.path, externalId: provModel.fileQName(file) });
            }
        }

        // Leaf bucket: an observed write with no in-process producer record — no producing activity,
        // so its generation edge falls to the step activity (`generation: "step"`, the fallback path).
        for (const entry of leaves) {
            const file = attest(entry);
            if (file === null) continue;
            Bus.emit("inflexa", { type: "prov.file_written", analysisId: input.resourceId, actor, model, file, generation: "step", step });
            registered.push({ path: file.path, externalId: provModel.fileQName(file) });
        }

        // Step-level attested-input registry: container-absolute reads strip to analysis-relative so a
        // prior read lands in the producing file's QName space (fact #3); the step's own `"own"`
        // reads are skipped, and a hash-less ref fails the step.
        for (const ref of input.collector.getTrackedInputs()) {
            // The step's own outputs re-surface here as reads; skip them, mirroring reconcile's skip.
            const source = ref.source;
            if (source === "own") continue;

            const path = readPath(ref, input.resourceId);

            // `fillInputHashesFromDisk` drops unattestable inputs (throwing only on real stat/hash/DB
            // faults), so every surviving tracked input carries a content hash; a hash-less ref here
            // is an upstream defect — fail registration rather than record a non-attested read.
            if (!ref.hash) {
                failed.push({
                    path,
                    error: `missing content hash for input ${path} — fillInputHashesFromDisk drops unattestable inputs so every surviving input carries a hash`,
                });
                continue;
            }

            const usedInput: ProvUsedInputRef = inputRef(path, ref.hash, source, ref.fileId);
            if (ref.analysisId !== undefined) usedInput.analysisId = ref.analysisId;
            Bus.emit("inflexa", { type: "prov.input_used", analysisId: input.resourceId, actor, step, input: usedInput });
        }

        return { registered, failed, failedCount: failed.length };
    };
    return {
        // A throw from below (a bus subscriber, the QName mint) comes back as a refusal with its reason,
        // never as a throw into the harness step. No suspend flag: a provenance fault fails the step, and
        // it is no reason to pause the analysis.
        register: (input: ArtifactRegistrationInput): ResultAsync<ExternalRegistrationResult, GateFailure> =>
            ResultAsync.fromPromise(Promise.try(registerOnBus, input), (cause): GateFailure => ({
                reason: `provenance registration threw: ${messageOf(cause)}`,
                suspend: false,
            })),
        // No-op: the artifact bytes already live in the host workspace tree, so there is nothing to push
        // to permanent storage (the managed adapter uploads them; the local host does not).
        sync: (): ResultAsync<void, NoticeFailure> => okAsync(undefined),
    };
}

/**
 * Realize the harness's optional `emitProvenance` dep as bus emission: map each of the three
 * run-lifecycle arms onto a `prov.*` event stamped with the system actor (cli version + commit).
 * This is the site that emits `prov.step_completed` (from the scheduler-settlement `step_completed`
 * arm — the only place every EXECUTED step is observed), NOT the artifact registry above. `model`
 * is the boot-resolved id of the model driving the step agent (see
 * {@link createBusArtifactRegistry}); it stamps `prov.step_completed` only — the run arms carry no
 * model because the issue scopes model association to the step and command activities the model
 * drove.
 *
 * The harness-supplied `analysisId` passes through unchanged — it equals the cli `analysisId` by the
 * trigger contract, and the recorder silently drops unknown ids. Every timestamp (`atMs`,
 * `durationMs`) passes THROUGH from the event. The workflow emits read them from the harness
 * checkpointed clock (`DBOS.now()`), which is replay-stable. The harness run canceler reads the wall
 * clock one time for the end events of a run that it cancels, because no replay fires them again.
 * This mapping NEVER reads a clock; doing so would diverge across replays and defeat the merge. The
 * mapping is fire-and-forget; the harness guards the call site so a throw here never fails the run.
 */
export function createRunProvenanceEmitter(model: ProvModelId): (event: RunProvenanceEvent) => void {
    return (event: RunProvenanceEvent): void => {
        switch (event.type) {
            case "run_started":
                Bus.emit("inflexa", {
                    type: "prov.run_started",
                    analysisId: event.analysisId,
                    actor: systemActor(),
                    run: { runId: event.runId, planSummary: event.planSummary, startedAtMs: event.atMs },
                });
                return;
            case "step_completed": {
                const outcome: ProvStepOutcome = { runId: event.runId, stepId: event.stepId, status: event.status, completedAtMs: event.atMs };
                if (event.durationMs !== undefined) outcome.durationMs = event.durationMs;
                Bus.emit("inflexa", { type: "prov.step_completed", analysisId: event.analysisId, actor: systemActor(), model, outcome });
                return;
            }
            case "run_completed":
                Bus.emit("inflexa", {
                    type: "prov.run_completed",
                    analysisId: event.analysisId,
                    actor: systemActor(),
                    outcome: { runId: event.runId, status: event.status, completedAtMs: event.atMs, durationMs: event.durationMs },
                });
                return;
            default: {
                // Exhaustiveness: a new RunProvenanceEvent variant must add its mapping here.
                const never: never = event;
                throw new Error(`unhandled run provenance event: ${JSON.stringify(never)}`);
            }
        }
    };
}

/**
 * A pair of sandbox provenance emitters whose stamped `{provider}/{model}` name can be swapped live,
 * exposed as STABLE delegating handles — the same shape the chat provider's `SwappableChatProvider`
 * gives. The run-engine deps bundles inject `artifactRegistry` and
 * `emitProvenance` ONCE at composition; a live model switch calls {@link swap}, which rebuilds only the
 * cli-owned inner emitters WITH the new name and re-points delegation. No field of any consumer-held
 * object is ever mutated, so a consumer that snapshots either reference at registration still observes
 * the swap — correctness is independent of when or how often the consumer reads its deps fields.
 */
export type SwappableSandboxEmitters = {
    /** Stable {@link ArtifactRegistry} the deps bundles inject — forwards `register` AND `sync` to the current inner. */
    readonly artifactRegistry: ArtifactRegistry;
    /** Stable run-provenance emitter fn the deps bundles inject — forwards to the current inner. */
    readonly emitProvenance: (event: RunProvenanceEvent) => void;
    /** Rebuild both inners WITH `name` stamped into each at construction, and re-point delegation. */
    swap(name: ProvModelId): void;
};

/**
 * Build the {@link SwappableSandboxEmitters} holder over an initial `{provider}/{model}` name.
 *
 * The two inners (`registry`, `emitter`) are the ONLY state a swap mutates; no consumer ever holds
 * them — consumers hold the stable outer `artifactRegistry` object and `emitProvenance` function, whose
 * methods read the CURRENT inner at call time. That is what makes the swap effective regardless of the
 * consumer's read discipline: re-pointing the inner is visible through every captured outer reference at
 * once, exactly as `SwappableChatProvider` re-points every captured provider handle. The name is baked
 * into each inner at construction (via the two prov-bridge constructors), so a swap re-stamps every
 * FUTURE step/run while in-flight work — excluded by the switch's idle gate — keeps its emitters.
 */
export function createSwappableSandboxEmitters(initialName: ProvModelId): SwappableSandboxEmitters {
    let registry = createBusArtifactRegistry(initialName);
    let emitter = createRunProvenanceEmitter(initialName);
    return {
        // Stable outer object: `register`/`sync` forward to whichever inner `swap` last installed. Both
        // params are contextually typed by the `ArtifactRegistry` seam, so no local type annotation is needed.
        artifactRegistry: {
            register: (input, session) => registry.register(input, session),
            sync: (input, session) => registry.sync(input, session),
        },
        // Stable outer function: reads the current inner emitter at call time.
        emitProvenance: (event) => emitter(event),
        swap(name) {
            registry = createBusArtifactRegistry(name);
            emitter = createRunProvenanceEmitter(name);
        },
    };
}

const log = getLogger("harness:prov");

/**
 * The live provenance name of the model that drives a session, as `{provider}/{model}`.
 *
 * A function and not a value, because a person can change the model of the conversation agent while
 * the runtime runs. The session emit reads the name at each act, thus every record names the model
 * that did it. The seam constructor takes this source, thus a session emit with no model cannot exist.
 */
export type ReportSessionModel = () => ProvModelId;

/** The four block acts name four different bus members, and they carry one payload shape. */
type ReportBlockMember = "prov.report_block_added" | "prov.report_block_changed" | "prov.report_block_removed" | "prov.report_block_moved";

/**
 * Realize the session emit of the seam as bus emission over one source of the live model: map each
 * observed act of a session onto its `prov.*` member, stamped with the system actor and that model.
 *
 * The agent does each of these acts, thus the record names the system actor and carries the model on
 * whose behalf it acted — the same treatment a model-driven step gets. The source is total and the
 * emit reads it at act time, thus every record names a model and a live agent switch re-stamps every
 * later act. The approval of a plan is the one act that a person does, thus it names the user actor
 * and no model.
 *
 * The mapping restates each payload into the cli's own ref names instead of forwarding the harness
 * object. Thus a widened seam shape fails to compile here, and it never reaches a subscriber
 * unannounced.
 */
export function createSessionEmit(sessionModel: ReportSessionModel): (event: SessionProvenanceEvent) => void {
    return (event: SessionProvenanceEvent): void => {
        // One name for the whole mapping, because the block helper below reads it inside its own body.
        const model = sessionModel();
        const actor = systemActor();
        const analysisId = event.analysisId;

        // The thread, the block, and its kind ride in as arguments, because the narrowing of the switch
        // below does not reach into this body.
        function emitBlockAct(type: ReportBlockMember, threadId: string, blockId: string, blockKind: string): void {
            Bus.emit("inflexa", { type, analysisId, actor, model, block: { threadId, blockId, blockKind } });
        }

        switch (event.type) {
            case "create-session": {
                const session: ProvSessionRef = { threadId: event.threadId, kind: event.sessionKind };
                // A root session has no parent, thus the key stays absent rather than carrying
                // `undefined` into the record.
                if (event.parentThreadId !== undefined) session.parentThreadId = event.parentThreadId;
                Bus.emit("inflexa", { type: "prov.session_created", analysisId, actor, model, session });
                return;
            }
            case "add-block":
                emitBlockAct("prov.report_block_added", event.threadId, event.blockId, event.blockKind);
                return;
            case "change-block":
                emitBlockAct("prov.report_block_changed", event.threadId, event.blockId, event.blockKind);
                return;
            case "remove-block":
                emitBlockAct("prov.report_block_removed", event.threadId, event.blockId, event.blockKind);
                return;
            case "move-block":
                emitBlockAct("prov.report_block_moved", event.threadId, event.blockId, event.blockKind);
                return;
            case "set-title":
                Bus.emit("inflexa", {
                    type: "prov.report_title_set",
                    analysisId,
                    actor,
                    model,
                    title: { threadId: event.threadId, title: event.title },
                });
                return;
            case "run-derivation":
                Bus.emit("inflexa", {
                    type: "prov.report_derivation_run",
                    analysisId,
                    actor,
                    model,
                    derivation: {
                        threadId: event.threadId,
                        outputPath: event.outputPath,
                        outputHash: event.outputHash,
                        scriptHash: event.scriptHash,
                        // Copied pair by pair, so nothing that the tool still holds reaches a subscriber.
                        sources: event.sources.map((s) => ({ path: s.path, hash: s.hash })),
                    },
                });
                return;
            case "preview":
                Bus.emit("inflexa", {
                    type: "prov.report_previewed",
                    analysisId,
                    actor,
                    model,
                    preview: { threadId: event.threadId, pagePath: event.pagePath, documentHash: event.documentHash },
                });
                return;
            case "record-version":
                Bus.emit("inflexa", {
                    type: "prov.report_version_recorded",
                    analysisId,
                    actor,
                    model,
                    version: { threadId: event.threadId, versionId: event.versionId, replaced: event.replaced },
                });
                return;
            case "write-file": {
                const call: ProvCallRef = { invocationId: event.invocationId, tool: event.tool };
                // A chat scope can carry no thread; the key then stays absent rather than
                // carrying `undefined` into the record.
                if (event.threadId !== undefined) call.threadId = event.threadId;
                // The flattened form of a session write: `generation: "call"` with no step ref, so
                // the kernel scopes the call QName by the thread instead of a step key.
                Bus.emit("inflexa", {
                    type: "prov.file_written",
                    analysisId,
                    actor,
                    model,
                    file: { path: event.path, hash: event.hash, size: event.size, producer: "file_tool" },
                    generation: "call",
                    call,
                });
                return;
            }
            case "run-script": {
                const script: ProvScriptRunRef = {
                    invocationId: event.invocationId,
                    // Copied pair by pair, so nothing that the tool still holds reaches a subscriber.
                    reads: event.reads.map((read) => ({ path: read.path, hash: read.hash })),
                    writes: event.writes.map((write) => ({ path: write.path, hash: write.hash, size: write.size })),
                    tools: [...event.tools],
                    ok: event.ok,
                };
                // A chat scope can carry no thread; the key then stays absent rather than carrying
                // `undefined` into the record. The same holds for a session that kept no copy of the script.
                if (event.threadId !== undefined) script.threadId = event.threadId;
                if (event.script !== undefined) script.script = { path: event.script.path, hash: event.script.hash, size: event.script.size };
                Bus.emit("inflexa", { type: "prov.script_run", analysisId, actor, model, script });
                return;
            }
            case "clone-repository": {
                const clone: ProvRepositoryCloneRef = {
                    invocationId: event.invocationId,
                    host: event.host,
                    repository: event.repository,
                    commit: event.commit,
                    directory: event.directory,
                    files: event.files.map((file) => ({ path: file.path, hash: file.hash, size: file.size })),
                };
                if (event.threadId !== undefined) clone.threadId = event.threadId;
                Bus.emit("inflexa", { type: "prov.repository_cloned", analysisId, actor, model, clone });
                return;
            }
            case "approve-plan": {
                // A person approves, and no model drives the act, thus the member carries the user
                // actor and no model. The kernel writes the approval at `atMs` and not at the clock
                // of the recorder, which is what places it before the start of its run. When the
                // host persisted the original approver's pseudonymous `actorId` (including `null`
                // for an anonymous approval), honor it so boot recovery never misattributes to the
                // session signed in at restart time.
                const approvalActor: ProvActor =
                    event.actorId === undefined
                        ? currentUserActor()
                        : event.actorId === null || event.actorId.length === 0
                          ? { kind: "anonymous" }
                          : { kind: "user", id: event.actorId };
                Bus.emit("inflexa", {
                    type: "prov.plan_approved",
                    analysisId,
                    actor: approvalActor,
                    approval: { threadId: event.threadId, planId: event.planId, runId: event.runId, approvedAtMs: event.atMs },
                });
                return;
            }
            default: {
                // Exhaustiveness: a new session event must add its mapping here.
                const never: never = event;
                throw new Error(`unhandled session provenance event: ${JSON.stringify(never)}`);
            }
        }
    };
}

/**
 * Realize the document read of the seam: give the stored provenance document of an analysis, with a
 * fresh attestation over the exact bytes that the page carries.
 *
 * The recorder writes the column on a debounced flush, thus a preview that reads at once would miss
 * the acts of the session that asks for it. The drain closes that window, and it costs one flush for
 * each preview.
 *
 * The read goes through `getVerifiedAnalysisProvenance` over the append-only chain (verifying
 * full genesis-to-tip hashes, Ed25519 signatures, external rollback anchor, legacy consistency,
 * and zero unsealed spool rows), not through `serializeProvenance` which seeds an unrecorded
 * document when nothing is stored yet. A document with no proof must not reach a page.
 *
 * Absence is a normal result and never an error: a vanished analysis row, an analysis with no
 * recorded provenance yet, a corrupt/unsealed chain, and a failed attestation build all give
 * nothing, and the page then renders with no provenance asset. Faults also reach the log.
 */
export async function readProvenanceExport(analysisId: string): Promise<ProvenanceExport | undefined> {
    await flushProvenanceAsync();

    const document = (await getVerifiedAnalysisProvenance(analysisId)).match(
        (json) => json,
        (e) => {
            log.error(
                { analysisId, err: e.type, detail: "detail" in e ? e.detail : undefined, cause: "cause" in e ? e.cause : undefined },
                "failed to verify and read the stored provenance; the page gets none",
            );
            return null;
        },
    );
    if (document === null) return undefined;

    const attestation = await buildAttestation(document);
    if (attestation.isErr()) {
        log.error({ analysisId, err: attestation.error.type }, "failed to build the attestation; the page gets no provenance");
        return undefined;
    }
    return { document, attestation: JSON.stringify(attestation.value) };
}

/**
 * Bind the whole {@link ProvenanceSeam} for the composition root: the run emit of the swappable
 * holder, the session emit over the live model source, and the document read.
 *
 * The source is a constructor parameter, thus a seam that cannot name the model of a session act is
 * unrepresentable. The two model mechanisms stay different on purpose. The run emit carries the name
 * that was stamped into its inner at construction, and the idle-gated agent switch re-stamps it
 * through {@link SwappableSandboxEmitters.swap}, so in-flight run work keeps the name it started
 * with. A session act has no such window: it must name the model at act time, thus the session emit
 * reads the source at each act instead.
 */
export function createProvenanceSeam(deps: { emitters: SwappableSandboxEmitters; sessionModel: ReportSessionModel }): ProvenanceSeam {
    return {
        emitRunEvent: deps.emitters.emitProvenance,
        emitSessionEvent: createSessionEmit(deps.sessionModel),
        readExport: readProvenanceExport,
    };
}

// The one installed seam. A process runs one embedded runtime, thus one seam. It is a module
// singleton and not a parameter, because the core bag, the run-engine deps, and the chat-turn engine
// must reach ONE object: a second binding would be a second, and possibly different, claim about a
// created session and about the model that made it.
let installedSeam: ProvenanceSeam | null = null;

/**
 * Install the seam of the boot, or clear it with `null`.
 *
 * A second install replaces the first, thus a re-boot needs no teardown of its own.
 */
export function installProvenanceSeam(seam: ProvenanceSeam | null): void {
    installedSeam = seam;
}

/**
 * The installed seam, or nothing while no boot has installed one.
 *
 * Absence is a normal condition and never an error: the harness reads an absent seam as absence, thus
 * a surface that runs before a boot records nothing and still works.
 */
export function provenanceSeam(): ProvenanceSeam | undefined {
    return installedSeam ?? undefined;
}

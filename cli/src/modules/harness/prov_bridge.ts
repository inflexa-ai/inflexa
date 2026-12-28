import { okAsync, ResultAsync } from "neverthrow";
import type {
    ActSession,
    AnsweredBy,
    ArtifactRegistrationInput,
    ArtifactRegistry,
    ExternalRegistrationResult,
    GateFailure,
    NoticeFailure,
    ProvenanceSeam,
    RunProvenanceEvent,
    SessionProvenanceEvent,
} from "@inflexa-ai/harness";

import { Bus } from "../../lib/bus.ts";
import type {
    ProvActModel,
    ProvCallRef,
    ProvCommandInputRef,
    ProvCommandRef,
    ProvFileKey,
    ProvFileRef,
    ProvModelId,
    ProvDownloadRef,
    ProvScriptRunRef,
    ProvSessionRef,
    ProvStepOutcome,
    ProvStepRef,
    ProvUsedInputRef,
} from "../../types/prov.ts";
import { provModel } from "../prov/document.ts";
import { currentUserActor, systemActor } from "../prov/prov.ts";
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
// satisfies the `ArtifactRegistry` seam's "MUST NOT touch the items" contract by construction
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

/** Which provider answered the replies of a piece of work: a run by its run id, and a chat by its thread id. */
export type ReplyProvider = {
    /** Note the start of a run or of a chat turn, with the time of its FIRST start. */
    readonly workStarted: (id: string, startedAtMs: number) => void;
    /** The provider slug for work that started in this process, else `null`. */
    readonly ofWork: (id: string | undefined) => string | null;
};

/**
 * One connection answers each reply of a process, because a change of the connection starts a new process. No reply
 * records its provider. Thus only work that started in this process has a known provider: work that goes on after a
 * restart can hold replies of the earlier connection. The time of the first start tells the two apart, because a
 * recovery gives it again. A pause or an approval waits in its process, thus it changes nothing.
 */
export function createReplyProvider(slug: string, now: () => number = Date.now): ReplyProvider {
    const processStartedAtMs = now();
    const known = new Set<string>();
    return {
        workStarted: (id, startedAtMs) => {
            if (startedAtMs >= processStartedAtMs) known.add(id);
            else known.delete(id);
        },
        ofWork: (id) => (id !== undefined && known.has(id) ? slug : null),
    };
}

/**
 * The model of one act as the document names it. The harness gives ids with no vendor, and `provider` is the slug of the
 * connection, which is a configured fact and never comes from the id. A null model stays null: nobody recorded it, and
 * the configured model would be a guess. The document has no name for a model without its provider, thus an unknown
 * provider also gives a null model.
 */
function actModel(provider: string | null, by: AnsweredBy): ProvActModel {
    if (provider === null) return { model: null };
    const named = (model: string): ProvModelId => `${provider}/${model}`;
    const act: ProvActModel = { model: by.model === null ? null : named(by.model) };
    if (by.askedModel !== undefined) act.askedModel = named(by.askedModel);
    return act;
}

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
 * earlier revision of the file (or with no hash at all) would otherwise point its `used` edge at a
 * `(path, hash)` entity this registration never registers. Resolving to the registered hash makes the edge land on a real entity by construction; a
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
 * Each command and each file-tool write names the model that wrote its call (`producer.by`), thus two calls of one
 * step can name two models. A leaf file has no known call, thus it names none: its step names the models.
 *
 * Three seam-contract facts shape the behavior:
 *
 *  1. The harness's post-step pipeline fails a step ONLY when `failedCount > 0`
 *     (`execution/post-step-pipeline.ts`). So a hash-less entry OR a hash-less input ref reported in
 *     `failed` will fail the step — which is intended (fail-fast attestation), because reconcile
 *     rehashes entries, and every tracked input that reaches here, except an `"own"` one, has a hash
 *     (the harness's `attestInputs` owns that rule). A missing hash is an upstream defect
 *     that must surface, not be papered over with a sentinel.
 *  2. The harness writes each `registered[].externalId` back onto its item keyed
 *     by `registered[].path`, and it only matches rows it upserted under the analysis-scoped path
 *     `runs/{runId}/{stepId}/…` (`execution/artifact-registration.ts`). The manifest entries arrive
 *     STEP-relative (`output/results.csv`), so `path` is prefixed to that analysis-scoped form here —
 *     otherwise the write-back silently no-ops and two steps writing the same relative path would
 *     collide onto one file entity. The same analysis-scoped path seeds the file QName, so the
 *     event, the QName, and the write-back key are one string. Inputs are READS, not registered
 *     artifacts — they carry no `externalId` and never enter `registered`.
 *  3. Tracked input refs (`getTrackedInputs()`) and record inputs carry container-absolute paths
 *     (`/{resourceId}/…`). The step's own outputs re-surface as `source: "own"` — skipped by the
 *     step-level registry (mirroring `attestInputs`'s reconcile-time skip) but RESOLVED to a
 *     command-scoped `source: "own"` input; the rest strip the mount prefix to analysis-relative — a
 *     `source: "artifact"` read then keys onto the SAME file QName the producing run emitted, chaining
 *     lineage across runs for free.
 */
export function createBusArtifactRegistry(replies: ReplyProvider): Pick<ArtifactRegistry, "register" | "sync"> {
    const registerOnBus = (input: ArtifactRegistrationInput): ExternalRegistrationResult => {
        // One actor stamp for the whole step — `systemActor()` is pure over pkg version + build
        // commit, so a single value across the step's events is identical to re-reading per event.
        const actor = systemActor();
        const step: ProvStepRef = { runId: input.runId, stepId: input.stepId };
        const provider = replies.ofWork(input.runId);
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
                ...actModel(provider, version.producer.by),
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
            const by = actModel(provider, producer.by);
            if (producer.type === "file_tool") {
                const call = callOf(producer);
                for (const file of files) {
                    Bus.emit("inflexa", { type: "prov.file_written", analysisId: input.resourceId, actor, ...by, file, generation: "call", call, step });
                    registered.push({ path: file.path, externalId: provModel.fileQName(file) });
                }
                continue;
            }

            const outputs: ProvFileKey[] = files.map((f) => ({ path: f.path, hash: f.hash }));
            const command = toCommandRef(producer, record, outputs, input.resourceId, input.runId, input.stepId, producedHashByPath, versionKeys);
            Bus.emit("inflexa", { type: "prov.command_executed", analysisId: input.resourceId, actor, step, command, ...by });
            for (const file of files) {
                Bus.emit("inflexa", { type: "prov.file_written", analysisId: input.resourceId, actor, ...by, file, generation: "command", step });
                registered.push({ path: file.path, externalId: provModel.fileQName(file) });
            }
        }

        // Leaf bucket: an observed write with no in-process producer record — no producing activity,
        // so its generation edge falls to the step activity (`generation: "step"`, the fallback path).
        for (const entry of leaves) {
            const file = attest(entry);
            if (file === null) continue;
            Bus.emit("inflexa", { type: "prov.file_written", analysisId: input.resourceId, actor, model: null, file, generation: "step", step });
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

            // The harness's `attestInputs` guarantees a hash here, so a hash-less ref is an
            // upstream defect — fail registration rather than record a non-attested read.
            if (!ref.hash) {
                failed.push({
                    path,
                    error: `missing content hash for input ${path} — reconcile guarantees one, so its absence is an upstream defect`,
                });
                continue;
            }

            const usedInput: ProvUsedInputRef = inputRef(path, ref.hash, source, ref.fileId);
            if (ref.analysisId !== undefined) usedInput.analysisId = ref.analysisId;
            if (ref.download !== undefined) usedInput.download = { ...ref.download };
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
 * arm — the only place every EXECUTED step is observed), NOT the artifact registry above. A step
 * names each model that answered in it, in order. The run arms name none, because the program
 * starts and ends a run.
 *
 * The harness-supplied `analysisId` passes through unchanged — it equals the cli `analysisId` by the
 * trigger contract, and the recorder silently drops unknown ids. Every timestamp (`atMs`,
 * `durationMs`) passes THROUGH from the event. The workflow emits read them from the harness
 * checkpointed clock (`DBOS.now()`), which is replay-stable. The harness run canceler reads the wall
 * clock one time for the end events of a run that it cancels, because no replay fires them again.
 * This mapping NEVER reads a clock; doing so would diverge across replays and defeat the merge. The
 * mapping is fire-and-forget; the harness guards the call site so a throw here never fails the run.
 */
export function createRunProvenanceEmitter(replies: ReplyProvider): (event: RunProvenanceEvent) => void {
    return (event: RunProvenanceEvent): void => {
        switch (event.type) {
            case "run_started":
                replies.workStarted(event.runId, event.atMs);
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
                const provider = replies.ofWork(event.runId);
                const models = event.models.map((by) => actModel(provider, by));
                Bus.emit("inflexa", {
                    type: "prov.step_completed",
                    analysisId: event.analysisId,
                    actor: systemActor(),
                    model: models.map(({ model }) => model),
                    askedModel: models.flatMap(({ askedModel }) => askedModel ?? []),
                    outcome,
                });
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

/** The four block acts name four different bus members, and they carry one payload shape. */
type ReportBlockMember = "prov.report_block_added" | "prov.report_block_changed" | "prov.report_block_removed" | "prov.report_block_moved";
type ReportBlockAct = Extract<SessionProvenanceEvent, { blockId: string }>;

/**
 * Realize the session emit of the seam as bus emission: map each observed act of a session onto its
 * `prov.*` member, stamped with the system actor and the model that wrote the tool call of the act.
 *
 * The approval of a plan is the act of a person, thus it names the user actor and no model. A session
 * that no agent started names no model either.
 *
 * The mapping restates each payload into the cli's own ref names instead of forwarding the harness
 * object. Thus a widened seam shape fails to compile here, and it never reaches a subscriber
 * unannounced.
 *
 * The session of the act names its run or its thread. Only an act with no model can come without a session.
 */
export function createSessionEmit(replies: ReplyProvider): (event: SessionProvenanceEvent, session?: ActSession) => void {
    return (event, session): void => {
        const thread = session?.scope.kind === "analysis" ? session.scope.threadId : undefined;
        const provider = replies.ofWork(session?.runFrame?.runId ?? thread);
        const actor = systemActor();
        const analysisId = event.analysisId;

        function emitBlockAct(type: ReportBlockMember, { by, threadId, blockId, blockKind }: ReportBlockAct): void {
            Bus.emit("inflexa", { type, analysisId, actor, ...actModel(provider, by), block: { threadId, blockId, blockKind } });
        }

        switch (event.type) {
            case "create-session": {
                const session: ProvSessionRef = { threadId: event.threadId, kind: event.sessionKind };
                // A root session has no parent, thus the key stays absent rather than carrying
                // `undefined` into the record.
                if (event.parentThreadId !== undefined) session.parentThreadId = event.parentThreadId;
                const by = event.by === undefined ? {} : actModel(provider, event.by);
                Bus.emit("inflexa", { type: "prov.session_created", analysisId, actor, ...by, session });
                return;
            }
            case "add-block":
                emitBlockAct("prov.report_block_added", event);
                return;
            case "change-block":
                emitBlockAct("prov.report_block_changed", event);
                return;
            case "remove-block":
                emitBlockAct("prov.report_block_removed", event);
                return;
            case "move-block":
                emitBlockAct("prov.report_block_moved", event);
                return;
            case "set-title":
                Bus.emit("inflexa", {
                    type: "prov.report_title_set",
                    analysisId,
                    actor,
                    ...actModel(provider, event.by),
                    title: { threadId: event.threadId, title: event.title },
                });
                return;
            case "run-derivation":
                Bus.emit("inflexa", {
                    type: "prov.report_derivation_run",
                    analysisId,
                    actor,
                    ...actModel(provider, event.by),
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
                    ...actModel(provider, event.by),
                    preview: { threadId: event.threadId, documentHash: event.documentHash },
                });
                return;
            case "record-version":
                Bus.emit("inflexa", {
                    type: "prov.report_version_recorded",
                    analysisId,
                    actor,
                    ...actModel(provider, event.by),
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
                    ...actModel(provider, event.by),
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
                Bus.emit("inflexa", { type: "prov.script_run", analysisId, actor, ...actModel(provider, event.by), script });
                return;
            }
            case "download": {
                const download: ProvDownloadRef = {
                    invocationId: event.invocationId,
                    files: event.files.map((file) => ({ path: file.path, hash: file.hash, size: file.size, source: { ...file.source } })),
                };
                if (event.threadId !== undefined) download.threadId = event.threadId;
                Bus.emit("inflexa", { type: "prov.files_downloaded", analysisId, actor, ...actModel(provider, event.by), download });
                return;
            }
            case "approve-plan":
                // A person approves, and no model drives the act, thus the member carries the user
                // actor and no model. The kernel writes the approval at `atMs` and not at the clock
                // of the recorder, which is what places it before the start of its run.
                Bus.emit("inflexa", {
                    type: "prov.plan_approved",
                    analysisId,
                    actor: currentUserActor(),
                    approval: { threadId: event.threadId, planId: event.planId, runId: event.runId, approvedAtMs: event.atMs },
                });
                return;
            default: {
                // Exhaustiveness: a new session event must add its mapping here.
                const never: never = event;
                throw new Error(`unhandled session provenance event: ${JSON.stringify(never)}`);
            }
        }
    };
}

/** The {@link ProvenanceSeam} of the cli, with each member bound. */
export type CliProvenanceSeam = {
    readonly emitRunEvent: ReturnType<typeof createRunProvenanceEmitter>;
    readonly emitSessionEvent: ReturnType<typeof createSessionEmit>;
};

/** The whole {@link ProvenanceSeam} for the composition root. */
export function createProvenanceSeam(replies: ReplyProvider): CliProvenanceSeam {
    return { emitRunEvent: createRunProvenanceEmitter(replies), emitSessionEvent: createSessionEmit(replies) } satisfies ProvenanceSeam;
}

// The one installed seam. A process runs one embedded runtime, thus one seam. It is a module
// singleton and not a parameter, because the core bag, the run-engine deps, and the chat-turn engine
// must reach ONE object: a second binding would be a second, and possibly different, claim about a
// created session.
let installedSeam: CliProvenanceSeam | null = null;

/**
 * Install the seam of the boot, or clear it with `null`.
 *
 * A second install replaces the first, thus a re-boot needs no teardown of its own.
 */
export function installProvenanceSeam(seam: CliProvenanceSeam | null): void {
    installedSeam = seam;
}

/**
 * The installed seam, or nothing while no boot has installed one.
 *
 * Absence is a normal condition and never an error: the harness reads an absent seam as absence, thus
 * a surface that runs before a boot records nothing and still works.
 */
export function provenanceSeam(): CliProvenanceSeam | undefined {
    return installedSeam ?? undefined;
}

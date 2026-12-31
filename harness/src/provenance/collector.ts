/**
 * Step-level provenance collector — tracks inputs consumed and outputs
 * produced within a single workflow step.
 *
 * Integrates with:
 *   - K8sSandbox executeCommand provenance (script reads + writes via inotify)
 *   - Data-mount filesystem write tracking (agent file-tool outputs)
 *   - The workspace read tools of the agent (`provenance/workspace-reads.ts`),
 *     whose host-side reads no exec frame names
 */

import type { AnsweredBy } from "./answered-by.js";
import { RESERVED_RESOURCE_ID } from "../auth/scope.js";
import type { ArtifactRecord } from "../execution/artifact-record.js";
import type { FileLooks } from "../workspace/file-looks.js";
import { isSafeId } from "../workspace/paths.js";
import type { ProvenanceRecord, InputContent, InputRef, InputSource, Producer, TemplateRender } from "./types.js";

/** A single observed write from the provenance frame.
 *
 * `hash` is left empty by `feedExecFrame` — it is the
 * responsibility of `attestInputs` to populate the hash
 * from disk just before registration, so the registered hash always
 * matches the bytes the storage backend will receive at upload time. Callers that
 * synthesize writes from a context where the bytes are already known
 * and stable (e.g., `recordFileToolWrite` for in-process agent tool
 * writes) may pass a non-empty hash directly.
 */
export type ObservedWrite = {
    /** Analysis-relative path (e.g., "runs/run-001/step-de/output/results.csv") */
    path: string;
    /** SHA-256 hash of the file content. Empty string when deferred to reconcile. */
    hash: string;
    /** File size in bytes. */
    size: number;
};

/** `looks`: what was at the paths of the act directly after it. Absent on a host with no provenance log. */
type ActCall = { readonly callId: string; readonly by: AnsweredBy; readonly looks?: FileLooks };

/** A path that a capture reported, and the layers of the capture that saw it. Only `inotify` watches folders. Each other layer runs inside the processes of the command. */
export type FileUse = { readonly path: string; readonly layers: readonly string[] };

/** A write of a file tool, with the bytes that landed. `path` is relative to the analysis. */
export type ToolWriteAct = ActCall & {
    readonly kind: "tool_write";
    readonly tool: string;
    readonly path: string;
    readonly hash: string;
    readonly size: number;
    readonly template?: TemplateRender;
};

export type CommandAct = ActCall & {
    readonly kind: "command";
    readonly command: string;
    readonly args: readonly string[];
    readonly exitCode: number;
    readonly durationMs?: number;
    readonly scriptPath?: string;
    /**
     * The paths are relative to the analysis, or absolute outside its tree. A word says why nobody knows the files of the command. A
     * capture misses changes, thus an absent path is no proof that the command did not change it.
     */
    readonly files: { readonly reads: readonly FileUse[]; readonly writes: readonly FileUse[] } | "disabled" | "truncated" | "no-frame";
};

/** A file whose bytes a read tool gave to the agent. `path` is relative to the analysis, or canonical under another root. */
export type ToolReadAct = {
    readonly kind: "tool_read";
    readonly path: string;
    /** What the host said when the tool read the file. `null` in a record from before the log. */
    readonly version: string | null;
    readonly size: number | null;
    /** The SHA-256 of the whole file. `null` when the tool did not have each byte of it. */
    readonly digest: string | null;
};

export type StepAct = ToolWriteAct | CommandAct | ToolReadAct;

// ── Input classification ────────────────────────────────────────────

/** Explicit classification context for a file read. Callers build this
 *  from the step's own coordinates (stepId/runId/dependsOn) instead of the
 *  collector parsing paths. */
export type InputClassificationContext = {
    source: InputSource;
    stepId?: string;
    runId?: string;
    analysisId?: string;
};

/**
 * The outcome of classifying one read: an input edge the step may assert, or
 * an explicit refusal naming the producing step it would have pointed at.
 *
 * A refusal is a value rather than a thrown error or an `input` classification.
 * Throwing would fail an exec over bookkeeping, and reclassifying as `input`
 * would launder a sibling's scratch file into an attestable analysis-level
 * input — a different fabrication, not a fix. The scraped ids ride along
 * because they are the only thing that makes a drop attributable to a
 * producing step in a log record.
 */
export type ReadClassification =
    | { readonly admissible: true; readonly context: InputClassificationContext }
    | { readonly admissible: false; readonly refRunId: string; readonly refStepId: string };

/**
 * Build classification context for a file read using known step metadata.
 *
 * Uses prefix matching against structured metadata — no path segment
 * extraction. The caller knows its own stepId/runId and its upstream
 * dependencies (dependsOn).
 *
 * For prior-run reads (paths under runs/ that don't match own run or
 * any dependsOn entry), this falls back to path extraction — see the
 * prior-run branch below for why.
 */
export function classifyReadPath(relativePath: string, ownStepId: string, ownRunId: string, dependsOn?: string[]): ReadClassification {
    if (relativePath.startsWith("/")) return classifyRootedRead(relativePath);
    if (relativePath.startsWith("data/") || relativePath.startsWith("dataprofile/")) {
        return { admissible: true, context: { source: "input" } };
    }

    // Everything under this run resolves off ONE segment — the first one after
    // the run id, which names the step owning that subtree. It is read once and
    // compared, rather than each case prefix-matching `runs/{runId}/{id}/`
    // independently, because a trailing separator is not guaranteed to be
    // present: an `opendir` of a step directory surfaces the bare name. Under
    // per-case prefixes every such directory read misses its own case and lands
    // on the refusal below — a step refusing an edge to itself, or to a
    // dependency it did declare.
    const ownRunPrefix = `runs/${ownRunId}/`;
    if (relativePath.startsWith(ownRunPrefix)) {
        const afterRun = relativePath.slice(ownRunPrefix.length);
        const slashIdx = afterRun.indexOf("/");
        const head = slashIdx >= 0 ? afterRun.slice(0, slashIdx) : afterRun;

        if (head === ownStepId) {
            return { admissible: true, context: { source: "own", stepId: ownStepId, runId: ownRunId } };
        }
        if (dependsOn?.includes(head)) {
            return { admissible: true, context: { source: "artifact", stepId: head, runId: ownRunId } };
        }
        // A same-run step this one never declared. It carries no ordering
        // guarantee relative to this step: its directory is mounted read-write in
        // its own container and may be mid-write, or hold a scratch file deleted
        // before this step reconciles, so nothing observed there is a stable
        // artifact this step can be said to have consumed. Declaration is the
        // available proof of stability — the scheduler admits a step only once
        // every declared dependency has completed, and a completed step never
        // writes into its tree again. An absent `dependsOn` therefore refuses
        // every sibling: absence of the declaration is not evidence of stability.
        //
        // `head` is the refusal's diagnostic attribution only; unlike the
        // prior-run branch below it feeds no classification. It is a step id for
        // any path that descends into a subtree, and a best guess for a bare
        // name, which the run directory also admits for its own run-scoped files
        // (`runs/{runId}/synthesis.json`) — indistinguishable from a step
        // directory by path alone, and refused either way.
        if (head) {
            return { admissible: false, refRunId: ownRunId, refStepId: head };
        }
    }

    // Prior-run fallback: a read under `runs/{otherRunId}/...` that is neither
    // this step's own run nor a `dependsOn` entry carries no step metadata
    // linking it, so the path segments are the only source for the
    // `{source: "artifact", runId, stepId}` classification. This is the one place
    // the provenance system extracts identity from path segments.
    if (relativePath.startsWith("runs/")) {
        const parts = relativePath.split("/");
        const priorRunId = parts[1];
        const priorStepId = parts[2];
        if (priorRunId && priorStepId) {
            return { admissible: true, context: { source: "artifact", stepId: priorStepId, runId: priorRunId } };
        }
    }

    return { admissible: true, context: { source: "input" } };
}

/**
 * A read under another root keeps its canonical path. A path under `/project` names a file of the project. A
 * path under another safe id names a file of another analysis, with its run and its step under `runs/`. The reconcile
 * (`attestInputs`) owns the outcome of each of them.
 */
function classifyRootedRead(path: string): ReadClassification {
    const [root = "", ...rest] = path.slice(1).split("/");
    if (root === RESERVED_RESOURCE_ID) return { admissible: true, context: { source: "project" } };
    if (!isSafeId(root)) return { admissible: true, context: { source: "input" } };
    const [top, runId, stepId] = rest;
    if (top === "runs" && runId !== undefined && runId !== "" && stepId !== undefined && stepId !== "") {
        return { admissible: true, context: { source: "artifact", analysisId: root, runId, stepId } };
    }
    return { admissible: true, context: { source: "artifact", analysisId: root } };
}

// ── Collector ───────────────────────────────────────────────────────

export type ProvenanceCollectorOptions = {
    stepId: string;
    runId: string;
    /** Step IDs this step depends on: a read of their outputs is admissible, a read of another step of the run is refused. */
    dependsOn?: string[];
};

export class ProvenanceCollector {
    readonly stepId: string;
    readonly runId: string;
    readonly dependsOn: string[];
    /** Prefix for converting analysis-relative write paths to step-relative. */
    private readonly stepPrefix: string;
    /**
     * Map from input file relative path (e.g., "inputs/Lab A Storage/trail_0/data.csv")
     * to fileId. Sourced from the data-mount filesystem's inputPathToFileId map
     * (passed by reference, populated lazily during filesystem init).
     */
    private inputFileIdMap?: Map<string, string>;

    /** Tracked reads from read-only mounts, keyed by `mountPath:relativePath`. */
    private readonly inputAccesses = new Map<string, InputRef>();
    private readonly toolReads = new Set<InputRef>();

    /** File tool write records, keyed by output path (relative to /artifacts). */
    private readonly fileToolRecords = new Map<string, ProvenanceRecord>();

    /** Command execution records, keyed by output path (relative to /artifacts). */
    private readonly commandRecords = new Map<string, ProvenanceRecord>();

    /**
     * Each earlier version of a step file with a known hash, in the order of the writes: a later write of the same
     * path replaced it. A command write has no hash until the reconcile, thus only a version that a file tool wrote
     * is here. A rendered script that the agent then edits keeps its render as one of these versions.
     */
    private readonly supersededRecords: ProvenanceRecord[] = [];

    /** The loop runs the calls that change something one at a time, thus the order of the acts is the order on the disk. */
    private readonly acts: StepAct[] = [];

    /** Refused read paths already narrated, so the same edge is reported once per step. */
    private readonly narratedRefusals = new Set<string>();

    constructor(opts: ProvenanceCollectorOptions) {
        this.stepId = opts.stepId;
        this.runId = opts.runId;
        this.dependsOn = opts.dependsOn ?? [];
        this.stepPrefix = `runs/${opts.runId}/${opts.stepId}/`;
    }

    recordAct(act: StepAct): void {
        this.acts.push(act);
    }

    /** Each act of the step, in the order in which they ran. */
    getActs(): readonly StepAct[] {
        return this.acts;
    }

    /**
     * Set the input file ID map (passed by reference from the data-mount filesystem).
     * Called after construction when the data mount filesystem is available.
     */
    setInputFileIdMap(map: Map<string, string>): void {
        this.inputFileIdMap = map;
    }

    /**
     * Claim the right to narrate a refused read, true only the first time this
     * step sees the path.
     *
     * A refusal reports one fact — a lineage edge that will not exist — and the
     * fact does not change when the same file is read again. Reads dedup within
     * one frame but not across them, and a step issues many execs against a tree
     * whose watch set spans the whole analysis, so an undeduped narration is a
     * steady stream rather than an exception. The signal exists to be noticed;
     * emitting it at that volume is what teaches a reader to filter it away.
     */
    claimRefusalNarration(relativePath: string): boolean {
        if (this.narratedRefusals.has(relativePath)) return false;
        this.narratedRefusals.add(relativePath);
        return true;
    }

    /**
     * Track a file read from a read-only mount.
     * Called by sandbox exec provenance frame processing.
     *
     * @param mountPath - The workspace mount path (e.g., "/a1/data" or "/a1" for single-mount)
     * @param relativePath - Path relative to the mount root; or, for a frame
     *   report naming somewhere outside the mount, the verbatim absolute path
     *   (see `stripMountPrefix`)
     * @param content - The hash and the size of the bytes that the caller read, or null when the reconcile attests them
     * @param context - Explicit classification context from the caller. When provided,
     *   the collector uses it directly instead of classifying from the path.
     * @returns the tracked ref, or `null` when the caller supplied no context and the
     *   path classifies as inadmissible — an undeclared same-run sibling, which must
     *   not become an attestation target.
     */
    trackInputAccess(mountPath: string, relativePath: string, content: InputContent | null, context: InputClassificationContext): InputRef;
    trackInputAccess(mountPath: string, relativePath: string, content: InputContent | null): InputRef | null;
    trackInputAccess(mountPath: string, relativePath: string, content: InputContent | null, context?: InputClassificationContext): InputRef | null {
        const key = `${mountPath}:${relativePath}`;
        const existing = this.inputAccesses.get(key);
        if (existing) return existing;

        // Use explicit context if provided, otherwise fall back to path classification
        let classification: InputClassificationContext;
        if (context) {
            classification = context;
        } else {
            const classified = classifyReadPath(relativePath, this.stepId, this.runId, this.dependsOn);
            if (!classified.admissible) return null;
            classification = classified.context;
        }
        // A still-absolute `relativePath` is a report the caller could not
        // relativize — it names somewhere outside the mount. It rides verbatim:
        // prepending the mount root would forge an in-tree name for a foreign
        // path, and reconcile (`attestInputs`) would then judge the
        // wrong path.
        const fullPath = relativePath.startsWith("/") ? relativePath : `${mountPath}/${relativePath}`;

        // Resolve fileId for analysis inputs via materialized file metadata map
        let fileId: string | undefined;
        if (classification.source === "input" && this.inputFileIdMap) {
            fileId = this.inputFileIdMap.get(relativePath);
        }

        const ref: InputRef = {
            path: fullPath,
            hash: content?.hash ?? "",
            source: classification.source,
            stepId: classification.stepId,
            runId: classification.runId,
            fileId,
        };
        if (classification.analysisId !== undefined) ref.analysisId = classification.analysisId;
        if (content?.size !== undefined) ref.size = content.size;
        this.inputAccesses.set(key, ref);
        return ref;
    }

    /**
     * Track a file whose content a read tool gave to the agent. A capture can report an open that failed, but the content of
     * such a file was there.
     */
    trackToolRead(mountPath: string, relativePath: string, content: InputContent | null): InputRef | null {
        const ref = this.trackInputAccess(mountPath, relativePath, content);
        if (ref === null) return null;
        this.toolReads.add(ref);
        if (ref.hash === "" && content !== null) {
            ref.hash = content.hash;
            ref.size = content.size;
        }
        return ref;
    }

    isToolRead(ref: InputRef): boolean {
        return this.toolReads.has(ref);
    }

    /**
     * Record a file tool write (write_file, edit_file).
     * Called after the data-mount filesystem records the artifact.
     *
     * File tool writes are agent-authored content — not derived from input
     * files via execution — so no inputs are attributed.
     */
    recordFileToolWrite(artifact: ArtifactRecord, by: AnsweredBy, looks?: FileLooks): void {
        const { path, hash, size, template, invocationId: callId, toolName: tool = "unknown" } = artifact;
        this.recordAct({ kind: "tool_write", callId, by, looks, tool, path, hash, size, template });

        // Normalize analysis-relative paths to step-relative (mirroring
        // recordCommandExecution) so file-tool and command records land in one
        // keyspace. Without this the cross-feed last-write-wins unlink dead-fires
        // and registration's step-relative lookup never finds this record.
        const outputPath = artifact.path.startsWith(this.stepPrefix) ? artifact.path.slice(this.stepPrefix.length) : artifact.path;

        // Last-write-wins: unlink any command record for this path, and keep the replaced version.
        // Post-step overwrites (e.g. summary generation) replace the command output.
        this.supersede(outputPath);
        this.commandRecords.delete(outputPath);

        const record: ProvenanceRecord = {
            outputPath,
            outputHash: artifact.hash,
            outputSize: artifact.size,
            producer: {
                type: "file_tool",
                tool,
                invocationId: artifact.invocationId,
                by,
                template: artifact.template,
            },
            inputs: [],

            scriptPath: null,
            stepId: this.stepId,
            runId: this.runId,
        };

        this.fileToolRecords.set(outputPath, record);
    }

    /**
     * Record outputs from a sandbox command execution.
     * Called after provenance frame processing extracts observed writes.
     *
     * When commandReads is provided, uses those as the inputs for this
     * command's provenance records (per-command scoping). Falls back to
     * snapshotting the global inputAccesses accumulator when not provided.
     *
     * `scriptPath` is the analysis-relative path of the script that the caller
     * resolved against the cwd of the exec. The argv alone cannot name it,
     * because a relative token means nothing without that cwd.
     */
    recordCommandExecution(
        command: string,
        args: string[],
        exitCode: number,
        durationMs: number,
        writes: ObservedWrite[],
        by: AnsweredBy,
        scriptPath?: string,
        commandReads?: InputRef[],
    ): void {
        // A read of a file of this step names the version on disk when the command ran: the latest version with a
        // known hash. The shared input ref holds no such hash, thus the read of each command gets its own copy.
        const inputs = (commandReads ?? Array.from(this.inputAccesses.values())).map((ref) => (ref.source === "own" ? this.versionedRead(ref) : ref));
        const timestamp = new Date().toISOString();

        const producer: Producer = {
            type: "command",
            command,
            args: args.length > 0 ? args : undefined,
            exitCode,
            durationMs,
            timestamp,
            by,
        };

        for (const write of writes) {
            // Normalize analysis-relative paths to step-relative so keys match
            // the data-mount filesystem's localArtifacts and the artifact manifest.
            const outputPath = write.path.startsWith(this.stepPrefix) ? write.path.slice(this.stepPrefix.length) : write.path;

            const record: ProvenanceRecord = {
                outputPath,
                outputHash: write.hash,
                outputSize: write.size,
                producer,
                inputs,
                scriptPath: scriptPath ?? null,
                stepId: this.stepId,
                runId: this.runId,
            };

            // Last-write-wins: unlink any file-tool record for this path, and keep the replaced version.
            this.supersede(outputPath);
            this.fileToolRecords.delete(outputPath);
            this.commandRecords.set(outputPath, record);
        }
    }

    /** Keep the current record of `outputPath` as a superseded version when its hash is known. */
    private supersede(outputPath: string): void {
        const current = this.commandRecords.get(outputPath) ?? this.fileToolRecords.get(outputPath);
        if (current !== undefined && current.outputHash !== "") this.supersededRecords.push(current);
    }

    /**
     * A command with an unknown list of writes ran: it can have replaced each file of the step, thus no file keeps its
     * writer. {@link keepUnchangedFileToolWrite} gives the writer back to a file that a tool wrote and that did not change.
     */
    supersedeAll(): void {
        for (const outputPath of [...this.fileToolRecords.keys(), ...this.commandRecords.keys()]) this.supersede(outputPath);
        this.fileToolRecords.clear();
        this.commandRecords.clear();
    }

    /**
     * A read of a file of this step, with the hash of the latest version that a tool wrote at that path. A read of a
     * path that no record holds, or whose latest version has no hash yet, stays as it is.
     */
    private versionedRead(ref: InputRef): InputRef {
        const marker = `/${this.stepPrefix}`;
        const at = ref.path.indexOf(marker);
        if (at < 0) return ref;
        const outputPath = ref.path.slice(at + marker.length);
        const current = this.commandRecords.get(outputPath) ?? this.fileToolRecords.get(outputPath);
        if (current === undefined || current.outputHash === "") return ref;
        return { ...ref, hash: current.outputHash };
    }

    /**
     * A command whose write leaves the bytes of the latest file-tool version of `outputPath` did not make the file. The
     * watcher of the sandbox reports a create or a rename that a host write makes just before a command, inside the
     * window of that command, for example the script that `run_template` writes and then runs. The file-tool record is
     * the current record of the path again, thus the version keeps its writer and its template. `hash` is the hash of the
     * bytes on disk after the step.
     */
    keepUnchangedFileToolWrite(outputPath: string, hash: string): void {
        if (this.fileToolRecords.has(outputPath)) return;
        let at = this.supersededRecords.length - 1;
        while (at >= 0 && this.supersededRecords[at]?.outputPath !== outputPath) at--;
        const version = this.supersededRecords[at];
        if (version === undefined || version.producer.type !== "file_tool" || version.outputHash !== hash) return;
        this.supersededRecords.splice(at, 1);
        this.commandRecords.delete(outputPath);
        this.fileToolRecords.set(outputPath, version);
    }

    /** Each earlier version of a step file with a known hash, in the order of the writes. */
    getSupersededRecords(): ProvenanceRecord[] {
        return [...this.supersededRecords];
    }

    /** The reads classified as `source: "input"`: the analysis inputs that the step read. */
    getAnalysisInputs(): InputRef[] {
        return Array.from(this.inputAccesses.values()).filter((ref) => ref.source === "input");
    }

    /**
     * All distinct input refs observed this step, any source. The returned refs
     * are the live objects also held by the per-command records, so repairing a
     * `hash` here (e.g. `attestInputs` filling read hashes from
     * disk) propagates into the registration payload.
     */
    getTrackedInputs(): InputRef[] {
        return Array.from(this.inputAccesses.values());
    }

    /**
     * Drop an input ref from lineage entirely — removes it from the tracked-input
     * map and from every record's `inputs` array (identity match, since the refs
     * are shared objects). `attestInputs` in
     * `execution/reconcile-manifest.ts` owns which reads it drops.
     */
    dropInput(ref: InputRef): void {
        for (const [key, val] of this.inputAccesses) {
            if (val === ref) {
                this.inputAccesses.delete(key);
                break;
            }
        }
        const scrub = (rec: ProvenanceRecord): void => {
            if (rec.inputs.some((i) => i === ref)) {
                rec.inputs = rec.inputs.filter((i) => i !== ref);
            }
        };
        for (const rec of this.commandRecords.values()) scrub(rec);
        for (const rec of this.fileToolRecords.values()) scrub(rec);
    }

    /**
     * Get merged, deduplicated provenance records.
     * Command records win over file-tool records for the same output path.
     */
    getRecords(): ProvenanceRecord[] {
        const merged = new Map<string, ProvenanceRecord>(this.fileToolRecords);

        // Command records overwrite file-tool records (command overwrote the file)
        for (const [path, record] of this.commandRecords) {
            merged.set(path, record);
        }

        return Array.from(merged.values());
    }

    /** Remove any record (command or file-tool) for the given output path. */
    removeRecord(path: string): void {
        this.commandRecords.delete(path);
        this.fileToolRecords.delete(path);
    }

    /**
     * Replace the existing record for `record.outputPath` while preserving
     * last-write-wins ordering (command beats file-tool). If a command record
     * exists, the replacement overwrites it; otherwise the file-tool record
     * is overwritten. If neither exists, the replacement is stored as a
     * file-tool record so `getRecords()` surfaces it.
     */
    replaceRecord(record: ProvenanceRecord): void {
        if (this.commandRecords.has(record.outputPath)) {
            this.commandRecords.set(record.outputPath, record);
            return;
        }
        this.fileToolRecords.set(record.outputPath, record);
    }
}

/**
 * Canonical workspace path resolver — shared between the read surface and
 * the sandbox-gated mutate surface.
 *
 * One module that maps agent-supplied paths to physical workspace-tree
 * locations under the frame-aware path model (see the harness-workspace-tools spec):
 *
 *   - A **relative** path resolves against the caller's `workingDir` (the
 *     agent's writable working directory; the analysis root when omitted, as
 *     for the conversation agent). Frame-local.
 *   - An **absolute `/{analysisId}/...`** path resolves against the analysis
 *     root regardless of `workingDir`. Frame-independent — the canonical
 *     interchange form for paths crossing an agent or frame boundary.
 *
 * The analysis root itself comes from the embedder through the
 * {@link ResolveWorkspaceRoot} seam — the harness owns the layout *inside*
 * the root, the embedder owns *where* the root lives. Host paths carry no
 * `{resourceId}` segment (the resolved root already identifies the resource);
 * the `/{resourceId}/…` form survives only as the container-side view, which
 * bind mounts keep independent of the host location.
 *
 * Both surfaces share this resolver, so a file a step writes is read back at
 * the identical path — agreement is structural, not re-implemented per tool.
 * `resolveForWrite` adds confinement: a resolved path outside `workingDir`
 * comes back `out_of_prefix` (the read surface skips that — it roams the tree
 * read-only).
 */

import { posix as posixPath, relative as relativePath, resolve as resolvePath, sep } from "node:path";

/**
 * The workspace-root resolution seam (see the workspace-root-resolution spec).
 *
 * Maps a resource id to the absolute host directory of that resource's
 * workspace tree. Supplied by the embedder at the composition root and closed
 * over once at workflow registration — the *function* is fixed per process,
 * its *result* varies per resource, which is what makes per-resource roots
 * compatible with DBOS's register-once model.
 *
 * Realization contract:
 *   - **Injective** — two live resources never resolve to the same root; the
 *     harness treats the root as exclusively owned and does not verify this.
 *   - **Durable-state-backed** — resolve from host state that survives the
 *     process (a DB row, a config map), never process memory, so a recovered
 *     workflow on a fresh process resolves correctly.
 *   - **Stable while the resource has an active run** — derived paths are
 *     recorded in durable step outputs; preventing mid-run moves is the
 *     embedder's job.
 *   - **Rejects on unknown resources** — inside DBOS bodies the awaited
 *     rejection must cross the step boundary as a throw so the step is durably
 *     recorded as failed (see `lib/result.ts` house rules).
 *
 * Async so that a realization can read host state (a marker file on a network
 * mount) without a block of the event loop.
 */
export type ResolveWorkspaceRoot = (resourceId: string) => Promise<string>;

/** Result of resolving a workspace path against the canonical layout. */
export type ResolvedPath = { readonly kind: "ok"; readonly absolute: string; readonly relative: string } | { readonly kind: "out_of_scope" };

/**
 * Result of resolving a path for a *write*: scope resolution plus confinement
 * to the caller's `workingDir`. `out_of_prefix` (in-tree but outside the
 * working directory) is distinct from `out_of_scope` (escaped the analysis
 * tree) so the model can correct toward its working directory rather than
 * guessing why the write failed. Both are data variants — never throws.
 */
export type WriteResolvedPath =
    | { readonly kind: "ok"; readonly absolute: string; readonly relative: string }
    | { readonly kind: "out_of_scope" }
    | { readonly kind: "out_of_prefix" };

/**
 * Resolve an agent-supplied path against the analysis tree under the
 * frame-aware model.
 *
 *   - **Relative** (no leading slash) → resolved against `workingDir`
 *     (defaults to the analysis root). E.g. with `workingDir` =
 *     `…/runs/{runId}/{stepId}`, `"output/x.csv"` → that step's output dir.
 *   - **Absolute `/{analysisId}/...`** → resolved against the analysis root,
 *     ignoring `workingDir`. Frame-independent.
 *
 * The returned `relative` is always **analysis-root-relative** (used to build
 * the in-sandbox `/{analysisId}/…` path). Returns `out_of_scope` for any input
 * that escapes the resolved workspace root (`..` traversal, absolute host
 * paths outside the tree, `/{otherAnalysisId}/...`).
 */
export function resolveWorkspacePath(args: {
    /** Absolute host root of the analysis's workspace tree (from the embedder's resolver). */
    readonly workspaceRoot: string;
    readonly analysisId: string;
    readonly path: string;
    /** Absolute host base that relative paths resolve against. Defaults to the analysis root. */
    readonly workingDir?: string;
}): ResolvedPath {
    const { workspaceRoot, analysisId, path } = args;

    if (path.length === 0 || path.includes("\0")) return { kind: "out_of_scope" };

    const analysisRoot = resolvePath(workspaceRoot);

    let absolute: string;
    if (path.startsWith("/")) {
        const stripped = stripAnalysisRoot(path, analysisId);
        if (stripped === null) return { kind: "out_of_scope" };
        absolute = resolvePath(analysisRoot, stripped);
    } else {
        const base = args.workingDir ?? analysisRoot;
        absolute = resolvePath(base, path);
    }

    if (absolute !== analysisRoot && !absolute.startsWith(analysisRoot + sep)) {
        return { kind: "out_of_scope" };
    }

    const relative = absolute === analysisRoot ? "" : absolute.slice(analysisRoot.length + 1);
    return { kind: "ok", absolute, relative };
}

/**
 * Resolve a path for a write: same frame-aware resolution as
 * `resolveWorkspacePath` (relative → `workingDir`, absolute → analysis root),
 * then confine the result to `workingDir`. A `..` escape from the tree is
 * `out_of_scope`; an in-tree path outside the working directory is
 * `out_of_prefix`. A path equal to `workingDir` itself is in-prefix.
 *
 * `workingDir` is the absolute host path of the agent's writable working
 * directory (for a plannable step, `stepWritePrefix(...)`).
 */
export function resolveForWrite(args: {
    /** Absolute host root of the analysis's workspace tree (from the embedder's resolver). */
    readonly workspaceRoot: string;
    readonly analysisId: string;
    readonly path: string;
    readonly workingDir: string;
}): WriteResolvedPath {
    const resolved = resolveWorkspacePath(args);
    if (resolved.kind === "out_of_scope") return { kind: "out_of_scope" };
    // The records of the harness take no write of an agent or a script, whatever the working directory.
    const relative = resolved.relative.split(sep).join("/");
    if (isPrivate(relative)) return { kind: "out_of_scope" };

    const prefix = resolvePath(args.workingDir);
    if (resolved.absolute !== prefix && !resolved.absolute.startsWith(prefix + sep)) {
        return { kind: "out_of_prefix" };
    }
    return { kind: "ok", absolute: resolved.absolute, relative: resolved.relative };
}

/**
 * The directory under a step directory that the agent of the step writes, and the one writable mount of its
 * sandbox. The agent gives it the structure of the work. The host writes the summary of the step beside it.
 */
export const STEP_WORK_DIR = "work";

/** The file of the summary of a step, in the step directory beside {@link STEP_WORK_DIR}. */
export const STEP_SUMMARY_FILE = "summary.md";

/**
 * Derive the canonical writable-prefix absolute path for a sandbox step: the work directory of the step.
 * Single source of truth — the agent does NOT supply this; it is computed
 * from the workspace root + run/step coordinates the workflow owns.
 */
export function stepWritePrefix(args: { readonly workspaceRoot: string; readonly runId: string; readonly stepId: string }): string {
    // `stepId` originates in an LLM-authored plan; validate before it becomes a
    // host directory path (this prefix is the mkdir target and the docker bind
    // source) so a crafted `..`/`/` segment cannot widen or escape the mount.
    assertSafeId(args.runId, "runId");
    assertSafeId(args.stepId, "stepId");
    return resolvePath(args.workspaceRoot, "runs", args.runId, args.stepId, STEP_WORK_DIR);
}

/**
 * The workspace-relative paths of the summary of a step: where the host writes it, and where a step that ran
 * before the work directory existed holds it. A reader takes the first one that exists.
 */
export function stepSummaryPaths(runId: string, stepId: string): readonly [current: string, legacy: string] {
    const stepDir = runStepDir(runId, stepId);
    return [`${stepDir}/${STEP_SUMMARY_FILE}`, `${stepDir}/output/${STEP_SUMMARY_FILE}`];
}

/**
 * Split a declared sandbox write tail into its segments, and refuse a tail that is
 * not one workspace-relative path.
 *
 * A tail names the one writable mount of a sandbox in place of the step directory.
 * It reaches the mount builders from a caller, thus it takes the same discipline as
 * a `stepId`: each segment passes {@link assertSafeId}, which refuses a separator,
 * a NUL, a shell-hostile char, and a pure-dot segment. An empty tail names the
 * workspace root itself, and an absolute tail names a host location. Both are
 * refused, because a write mount must be a directory inside the tree.
 *
 * The segments come back so a host-path builder joins the validated parts, and it
 * never re-splits the raw text.
 */
export function assertSafeTail(tail: string, label = "writableTail"): string[] {
    if (tail.length === 0 || tail.startsWith("/")) {
        throw new Error(`Invalid ${label}: ${tail}`);
    }
    const segments = tail.split("/");
    for (const segment of segments) {
        assertSafeId(segment, label);
    }
    return segments;
}

/**
 * Derive the host path of a declared write tail under a workspace root.
 *
 * The counterpart of {@link stepWritePrefix} for a sandbox that declares its own
 * write tail. The tail passes the same validation before it becomes a host
 * directory path, thus a crafted segment cannot widen or escape the mount. This is
 * the one builder of that path: the host makes the directory with it, and the
 * Docker bind source comes from it.
 */
export function tailWritePrefix(args: { readonly workspaceRoot: string; readonly tail: string }): string {
    return resolvePath(args.workspaceRoot, ...assertSafeTail(args.tail));
}

/**
 * Map a host-side absolute path within an analysis's workspace tree to its
 * in-sandbox absolute path. The tree is bind-mounted at `/{resourceId}`, so
 * the sandbox path is the resource id plus the root-relative tail — the host
 * location of the root never leaks into the container. Single source of truth
 * for the `execute_command` cwd and for the working directory
 * a step briefing names (see the harness-workspace-tools spec).
 */
export function toSandboxPath(workspaceRoot: string, resourceId: string, hostAbsPath: string): string {
    const tail = relativePath(workspaceRoot, hostAbsPath).split(sep).join("/");
    // A `..`-leading tail means `hostAbsPath` is not under `workspaceRoot`; every
    // current caller passes an in-tree path (a step write prefix), so this is a
    // guard against a future miswire producing `/{resourceId}/../…`, not a
    // reachable case today.
    if (tail === ".." || tail.startsWith("../")) {
        throw new Error(`toSandboxPath: host path escapes the workspace root: ${hostAbsPath}`);
    }
    return joinAnalysisRoot(resourceId, tail);
}

/**
 * Map an analysis-root-relative path to the frame-independent `/{resourceId}/…`
 * form this module defines at the top of the file.
 *
 * A record that outlives one agent stores the root-relative form, because that
 * form does not depend on where a host puts the root. But a reader always reads
 * inside a frame, and an agent whose working directory is a step directory
 * resolves `data/inputs/x.csv` against that step directory. Thus one stored path
 * is correct in the store and wrong in the message. This is the projection that a
 * renderer applies before a stored path reaches an agent.
 *
 * The input comes from a record and it is a POSIX path, thus it normalizes under
 * POSIX rules. The read is tolerant of the near-misses that a model writes: a
 * leading slash, a `./` prefix, and a doubled separator all name the same file,
 * and a path that already carries the correct root passes through. A tail that
 * climbs above the root is returned as it is, because such a path must fail at
 * the resolver as `out_of_scope`. A prefix would only make it look canonical.
 */
export function toAnalysisRootPath(resourceId: string, path: string): string {
    return toRootedPath(`/${resourceId}`, path);
}

/** The projection of {@link toAnalysisRootPath} under any container root, for example the root of the files of a source. */
export function toRootedPath(root: string, path: string): string {
    const trimmed = path.trim();
    if (trimmed === "") return root;

    // Already rooted: normalize the tail, then attach the root again.
    const rooted = trimmed === root ? "" : trimmed.startsWith(`${root}/`) ? trimmed.slice(root.length + 1) : null;
    if (rooted !== null) return joinRoot(root, normalizeTail(rooted));

    // A record holds no host path. Thus a leading slash is how a model writes the
    // same root-relative path, and the remainder is the tail.
    const tail = normalizeTail(stripLeadingSlashes(trimmed));
    if (tail === ".." || tail.startsWith("../")) return trimmed;
    return joinRoot(root, tail);
}

/** A container root plus a tail. An empty tail gives the bare root. */
function joinRoot(root: string, tail: string): string {
    return tail === "" ? root : `${root}/${tail}`;
}

/** `/{resourceId}` plus a tail. An empty tail gives the bare root. */
function joinAnalysisRoot(resourceId: string, tail: string): string {
    return tail === "" ? `/${resourceId}` : `/${resourceId}/${tail}`;
}

/** Collapse `.`, `..`, and a doubled separator in a POSIX tail. A bare `.` becomes empty. */
function normalizeTail(tail: string): string {
    if (tail === "") return "";
    const normalized = posixPath.normalize(tail);
    if (normalized === "." || normalized === "./") return "";
    return normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

/**
 * Where the embedder stages the inputs of an analysis, workspace-root-relative
 * (see the data-profile-init spec). The inputs are immutable: no file tool of the
 * harness writes under this directory.
 */
export const STAGED_INPUT_ROOT = "data/inputs";

/**
 * Parent of every report session, workspace-root-relative. Callers that
 * enumerate the sessions join this. Callers that address one join
 * {@link reportSessionDir}. Both spell the segment through this constant, thus
 * the tree has one owner.
 */
export const REPORT_SESSIONS_ROOT = "report-sessions";

/**
 * Directory of one report session, workspace-root-relative. The page of the
 * session and its staged assets live under this one directory. Thus a host that
 * reclaims the files of a purged session names each directory through this
 * helper. The host restates no layout of the harness.
 */
export function reportSessionDir(threadId: string): string {
    assertSafeId(threadId, "threadId");
    return `${REPORT_SESSIONS_ROOT}/${threadId}`;
}

/**
 * Directory of the derived tables of one report session, workspace-root-relative.
 *
 * The derivation writes its output here, and the record prunes an output that the recorded document does
 * not name. Both spell the segment through this helper, thus the write and the prune scope cannot
 * disagree.
 */
export function reportSessionDerivedDir(threadId: string): string {
    return `${reportSessionDir(threadId)}/derived`;
}

/** Parent of the scratch directory of each conversation, workspace-root-relative. */
export const CONVERSATION_SESSIONS_ROOT = "conversation-sessions";

/**
 * The scratch directory of one conversation, workspace-root-relative: the scripts that its turns ran, and the
 * files that those scripts derived.
 */
export function conversationSessionDir(threadId: string): string {
    assertSafeId(threadId, "threadId");
    return `${CONVERSATION_SESSIONS_ROOT}/${threadId}`;
}

/**
 * For an analysis-rooted input (`/{analysisId}/...`), strip the leading
 * `/{analysisId}/` segment so it can be resolved relative to the analysis
 * root. Returns `null` if the first segment does not match `analysisId` —
 * paths under a different analysis or system paths like `/etc/passwd` are
 * rejected here.
 */
function stripAnalysisRoot(path: string, analysisId: string): string | null {
    const withoutLead = path.slice(1);
    const slashIdx = withoutLead.indexOf("/");
    const firstSegment = slashIdx === -1 ? withoutLead : withoutLead.slice(0, slashIdx);
    if (firstSegment !== analysisId) return null;
    return slashIdx === -1 ? "" : withoutLead.slice(slashIdx + 1);
}

/** The text without its leading slashes. */
function stripLeadingSlashes(value: string): string {
    let start = 0;
    while (start < value.length && value.charAt(start) === "/") start++;
    return value.slice(start);
}

/**
 * True when `value` is a safe single path segment: the safe-id charset (word
 * chars, `.`, `-` — no slash, NUL, or shell-hostile char) AND not a pure-dot
 * segment (`.`/`..`), which the charset otherwise admits and which `resolve`/`join`
 * would treat as the current/parent directory and use to climb the tree. The one
 * definition of "safe id", shared by the throwing {@link assertSafeId} at path
 * builders and the plan validator (`validate-plan.ts`), so a stepId is judged the
 * same at plan time and at mount time.
 */
export function isSafeId(value: string): boolean {
    return isSafeIdCharset(value) && value !== "." && value !== "..";
}

function isSafeIdCharset(value: string): boolean {
    if (value.length === 0) return false;
    return Array.from(value).every(
        (char) => (char >= "a" && char <= "z") || (char >= "A" && char <= "Z") || (char >= "0" && char <= "9") || char === "_" || char === "." || char === "-",
    );
}

/**
 * Throwing form of {@link isSafeId} for the mount/host-path builders. Ids are
 * harness-minted UUIDs on every trusted path, but `stepId` reaches these builders
 * straight from an LLM-authored plan, so this is the boundary that keeps a crafted
 * id from re-rooting a mount or a host write. Exported so the mount-plan builders
 * (the container-path source of truth) validate the same way.
 */
export function assertSafeId(value: string, label: string): void {
    if (!isSafeId(value)) {
        throw new Error(`Invalid ${label}: ${value}`);
    }
}

/**
 * The directory of the harness under each workspace root: the exec records of the sandbox leases. No workspace tool
 * lists or reads it, and no artifact walk reaches it.
 */
export const HARNESS_PRIVATE_DIR = ".sandbox";

/** Whether a path below a root is in the records of the harness. A disk can ignore the case of a name, thus the case does not count. */
export function isPrivate(relative: string): boolean {
    return relative.split("/", 1)[0]?.toLowerCase() === HARNESS_PRIVATE_DIR;
}

/** The parent of each run directory, workspace-root-relative. Only the steps of a run write below it. */
export const RUNS_ROOT = "runs";

/** Root directory for a specific workflow run, workspace-root-relative. */
export function runDir(runId: string): string {
    assertSafeId(runId, "runId");
    return `${RUNS_ROOT}/${runId}`;
}

/** Step directory within a run, workspace-root-relative. */
export function runStepDir(runId: string, stepId: string): string {
    assertSafeId(runId, "runId");
    assertSafeId(stepId, "stepId");
    return `${RUNS_ROOT}/${runId}/${stepId}`;
}

/**
 * The run that holds the files of a step: the run that a retry reused the step from, else `runId`. A step id is model
 * text, thus the lookup takes only an own key: `constructor` names no run.
 */
export function stepRunId(reusedStepRunById: Readonly<Record<string, string>> | undefined, stepId: string, runId: string): string {
    return reusedStepRunById !== undefined && Object.hasOwn(reusedStepRunById, stepId) ? (reusedStepRunById[stepId] ?? runId) : runId;
}

/** Report output directory, workspace-root-relative. */
export function reportDir(reportId: string): string {
    assertSafeId(reportId, "reportId");
    return `reports/${reportId}`;
}

/**
 * Reserved id of the run-phase synthesis row in `cortex_step_executions` — the
 * ledger row `executeAnalysis` writes for run-level synthesis so progress
 * readers see the phase. The reservation is a layout fact as much as a ledger one: a plan step with this
 * id would collide with the row's primary key AND put its step directory
 * `runs/{runId}/synthesis/` beside the run-level `runs/{runId}/synthesis.json`.
 * Plan validation rejects it (see validate-plan).
 */
export const SYNTHESIS_STEP_ID = "synthesis";

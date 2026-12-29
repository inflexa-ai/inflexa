/**
 * Sandbox-client types — the wire/persistence shapes that cross the
 * submit/poll protocol (see the harness-sandbox-exec spec) and the lease table.
 *
 * `SandboxRef` is the handle the harness uses to talk to a live sandbox. A lease
 * row persists the same shape (`PersistedSandboxRef`, from
 * `harness/state/schema.ts`).
 */

import type { V1Volume } from "@kubernetes/client-node";
import type { ResultAsync } from "neverthrow";
import { z } from "zod";

import type { ResourceCoordinates, RunSession, SpawnSession } from "../auth/types.js";
import type { ResourceSpec } from "../config/resource-limits.js";
import type { GateFailure, GateRefusal } from "../lib/hooks.js";
import type { PackageQuery } from "./package-identity.js";
import type { PersistedSandboxRef } from "../state/schema.js";

export const SandboxBackend = z.enum(["docker", "k8s"]);
export type SandboxBackend = z.infer<typeof SandboxBackend>;

/**
 * The declared owner of the sandbox toolchain. `"image"` states that the
 * image owns the interpreters, conda, and Node. `"store"` states that the
 * mounted store owns them. An absent config field means `"store"`, thus an
 * old embedder keeps its environment and its prompt prefix. The harness keys
 * the resolver env and the orient-core prompt text on this declared value
 * only, and it never infers its host.
 */
export type ToolchainSource = "image" | "store";

/**
 * A resolved farm. `farmPath` is a host directory for the Docker backend,
 * and a PVC-relative path for the K8s backend. `cachePath` is the optional
 * per-analysis read-write cache. When it is present, the backend mounts it
 * at `/mnt/libs/cache`.
 */
export type FarmLocation = {
    readonly farmPath: string;
    readonly cachePath?: string;
};

/** The answer of a farm resolver: a usable farm, or a refusal that carries the reason of the embedder. */
export type FarmResolution = { readonly kind: "available"; readonly location: FarmLocation } | { readonly kind: "unavailable"; readonly reason: string };

/**
 * Resolve the farm of one resource: an analysis, or the source of a profile. A backend calls this at each
 * `createSandbox`, thus a new farm reaches the next sandbox with no restart.
 *
 * The resolver carries the mount gate when the backend cannot. On a
 * volume-backed farm (K8s) the host cannot stat `farmPath`, thus the
 * resolver MUST answer `unavailable` when the `inflexa.lock` of the farm
 * does not parse. A backend with a host-readable path (Docker) proves the
 * lock itself, after the resolution.
 */
export type ResolveAnalysisFarm = (resource: ResourceCoordinates) => Promise<FarmResolution>;

/**
 * Where the farm of an analysis comes from. A required field of each sandbox
 * backend config — the harness never invents a farm location, and it reads
 * no store-root `current` pointer. `fixed` names one farm for every
 * analysis. `per-analysis` supplies a resolver.
 */
export type FarmSource = { readonly kind: "fixed"; readonly location: FarmLocation } | { readonly kind: "per-analysis"; readonly resolve: ResolveAnalysisFarm };

/**
 * One outcome per query, index-aligned with the query array.
 *
 * `spelling` echoes the spelling of its query verbatim, never a normalized
 * form. A caller quotes it into a remedy (`inflexa store add <spelling>`), and
 * an R name is case-sensitive with dots, thus a normalized echo would name a
 * package that no repository holds.
 *
 * - `linked` — the pool held the package, and this call linked it.
 * - `present` — the farm linked it already.
 * - `absent` — the pool does not hold it. `acquisitionPossible` states that
 *   the host can acquire that ecosystem, or that it cannot. `detail`, when
 *   the realization gives one, classifies the miss in host terms — in
 *   flight, failed with a recorded reason, or never requested — and the
 *   launch refusal renders it beside the name.
 * - `collision` — the query resolves to two store directories: two
 *   versions of one distribution, or one spelling that both tracks hold. The
 *   outcome is terminal for the query. `detail`, when the realization
 *   gives one, names the two pins and the packages that need each side —
 *   without it, a caller must guess which package pulls each pin, and a
 *   wrong guess sends it into store surgery. For one spelling in two tracks
 *   the detail names the two identity keys instead.
 * - `unavailable` — the link pass itself could not answer: an unreadable
 *   dependency graph, a locked farm. The reason says why. It says NOTHING
 *   about the presence of the package, and it must never render as an
 *   absence — a false absence sends a caller chasing packages the pool
 *   holds.
 */
export type PackageRequestOutcome =
    | { readonly kind: "linked"; readonly spelling: string; readonly version: string }
    | { readonly kind: "present"; readonly spelling: string; readonly version: string }
    | { readonly kind: "absent"; readonly spelling: string; readonly acquisitionPossible: boolean; readonly detail?: string }
    | { readonly kind: "collision"; readonly spelling: string; readonly storeDirs: readonly [string, string]; readonly detail?: string }
    | { readonly kind: "unavailable"; readonly spelling: string; readonly reason: string };

/**
 * The farm-extension seam. The realization of the embedder links host-staged
 * packages into the farm of the analysis. It never installs, downloads, or
 * acquires. A link is live in a sandbox that already runs, because the farm
 * rides a bind mount.
 *
 * The seam speaks the query of the `package-identity` capability, thus the
 * host resolves the identity and the harness never folds a name.
 *
 * A failure of one package is an outcome. An `err` means that the whole
 * call gave no answer, and the harness reads it as `unavailable` for each
 * query.
 */
export type ExtendAnalysisFarm = (analysisId: string, queries: readonly PackageQuery[]) => ResultAsync<readonly PackageRequestOutcome[], GateFailure>;

/**
 * Per-sandbox-machine liveness verdict. `passedLimit` is there only when
 * `alive` is false and the backend names the limit that ended the machine:
 * the memory (Docker `State.OOMKilled`; K8s container terminated reason
 * `OOMKilled`) or the disk of the pod (an eviction by the kubelet).
 */
export type SandboxLiveness = {
    readonly alive: boolean;
    readonly passedLimit?: SandboxLimit;
};

export type SandboxLimit = "memory" | "disk";

/**
 * The disk of one sandbox on its node, in GiB: `/tmp`, and each other file outside the mounts. The node reserves
 * `requestGb`. When its disk gets full, the kubelet first ends the pods that use more than their request.
 */
export type SandboxDisk = { readonly requestGb: number; readonly limitGb: number };

export type SandboxRef = PersistedSandboxRef;

/**
 * One tracked file operation in the sandbox-server provenance frame.
 * Mirrors Go's `ProvenanceEntry` (`images/sandbox-base/server/provenance.go`):
 * an absolute container path plus the capture layers that observed it.
 */
export const ProvenanceFrameEntrySchema = z.object({
    path: z.string(),
    layers: z.array(z.string()).default([]),
});
export type ProvenanceFrameEntry = z.infer<typeof ProvenanceFrameEntrySchema>;

/**
 * A program in the sandbox can send a path with a NUL to the tracker. No disk has such a path, thus its entry goes here: a call record
 * loses its NULs, and then the path is another one.
 */
const ProvenanceFrameEntriesSchema = z
    .array(ProvenanceFrameEntrySchema)
    .transform((entries) => entries.filter(({ path }) => !path.includes("\0")))
    .default([]);

/**
 * Runtime file-I/O frame sandbox-server attaches to the terminal result.
 * Mirrors Go's `provenancePayload` — every field is
 * `omitempty` on the wire, so each arm defaults so a completion that
 * omits the frame (or any arm) still parses.
 */
export const ProvenanceFrameSchema = z.object({
    disabled: z.boolean().default(false),
    /** The host dropped the list, because the answer of the sandbox passed the limit. The command ran to its end. */
    truncated: z.boolean().optional(),
    reads: ProvenanceFrameEntriesSchema,
    writes: ProvenanceFrameEntriesSchema,
    /** Only the looks at the files use them (`workspace/file-looks.ts`): the records of the registry hold no removal. */
    deletes: ProvenanceFrameEntriesSchema,
});
export type ProvenanceFrame = z.infer<typeof ProvenanceFrameSchema>;

/**
 * What one exec cost the sandbox, as the kernel accounted it at reap time.
 * Mirrors Go's `resourceUsage` (`images/sandbox-base/server/executor.go`):
 * the peak resident set of the command and of every descendant it waited for,
 * and the CPU that same tree burned.
 *
 * Every member is tolerant. A sandbox image that predates the frame sends no
 * `usage` at all, an older or newer one can send a subset, and a malformed
 * frame falls back to absent rather than failing the parse — telemetry never
 * costs a caller its exec result.
 */
export const ExecUsageSchema = z
    .object({
        peakMemoryBytes: z.number().nonnegative().optional(),
        cpuMillis: z.number().nonnegative().optional(),
    })
    .optional()
    .catch(undefined);
export type ExecUsage = z.infer<typeof ExecUsageSchema>;

/**
 * Final outcome of a single exec, returned by `SandboxClient.exec`. Mirrors
 * the sandbox-server completion payload plus a discriminant for a synthetic
 * failure: the machine died under the exec.
 */
export const ExecResultSchema = z.object({
    execId: z.string(),
    exitCode: z.number().nullable(),
    stdout: z.string().default(""),
    stderr: z.string().default(""),
    durationMs: z.number().nullable(),
    timedOut: z.boolean().default(false),
    /**
     * Set when sandbox-server dropped output past the per-stream cap it was
     * given. The total is what the command actually produced, which is what
     * separates "printed nothing" from "printed more than we kept" — without it
     * a capped stream and an empty one are indistinguishable downstream.
     *
     * Optional because a sandbox image that pre-dates the cap omits both, and
     * because a synthetic failure carries neither.
     */
    stdoutTruncated: z.boolean().optional(),
    stderrTruncated: z.boolean().optional(),
    stdoutTotalBytes: z.number().int().nonnegative().optional(),
    stderrTotalBytes: z.number().int().nonnegative().optional(),
    /**
     * Set when the machine died under the exec, or when a new machine of the lease found the exec lost. The sandbox
     * module adds the memory limit of the grant, thus the agent can tell its own memory use from an outside cause.
     */
    syntheticFailure: z
        .object({
            reason: z.string(),
            memoryLimitGb: z.number().optional(),
        })
        .optional(),
    /** Set by sandbox-server on the record of an exec that a restart of the machine cut. */
    lost: z.object({ reason: z.string() }).optional(),
    /** Runtime file-I/O frame from sandbox-server. Absent from a synthetic failure. */
    provenance: ProvenanceFrameSchema.optional(),
    /**
     * Kernel accounting of the exec, for the sandbox-sizing histograms. Absent
     * from a synthetic failure, from a sandbox image that predates the
     * frame, and from any exec whose command never spawned.
     */
    usage: ExecUsageSchema,
});
/** `hasStarted` is `false` when no machine took the command. Only the host knows it, thus the schema drops it from the answer of a sandbox. */
export type ExecResult = z.infer<typeof ExecResultSchema> & { readonly hasStarted?: false };

/**
 * One buffered progress event in a poll response: the sandbox's monotonic
 * per-exec sequence number (the poll cursor) plus the event payload the host
 * forwards via `emit`.
 */
export const PollEventSchema = z.object({
    seq: z.number().int(),
    payload: z.json(),
});
export type PollEvent = z.infer<typeof PollEventSchema>;

/**
 * Body of `GET /exec/{execId}?since={cursor}`. Mirrors Go's
 * `pollResponseBody`: the events newer than the caller's cursor, the new
 * high-water `cursor`, a `truncated` marker set once the ring shed an event,
 * and — once the exec is terminal — the completion `result` (with its
 * provenance frame).
 */
export const PollResponseSchema = z.object({
    status: z.enum(["running", "completed", "failed"]),
    events: z.array(PollEventSchema).default([]),
    cursor: z.number().int(),
    /**
     * Sticky ring-shed marker. Deliberately unused by the poll loop — the
     * seq-gap arithmetic detects sheds without it — but kept on the wire for
     * consumers that want the sandbox's own flag rather than deriving it.
     */
    truncated: z.boolean().default(false),
    result: ExecResultSchema.optional(),
});
export type PollResponse = z.infer<typeof PollResponseSchema>;

/**
 * One command for `SandboxClient.exec`. It carries no exec id: the exec
 * derives its id from the durable step it runs in.
 */
export type ExecRequest = {
    readonly command: readonly string[];
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string>>;
    readonly timeoutSeconds?: number;
};

/** Wire shape the exec POSTs to sandbox-server's `/exec`. */
export type SubmitExecBody = {
    command: string[];
    execId: string;
    cwd?: string;
    env?: Record<string, string>;
    timeoutSeconds?: number;
    /**
     * Per-stream retention budget for the sandbox. Omitting them leaves the
     * sandbox unbounded, which is how a server that pre-dates the fields
     * behaves; the host caps on receipt regardless, so the difference is how
     * many bytes cross the wire, not what the caller ends up with.
     */
    stdoutByteCap?: number;
    stderrByteCap?: number;
};

/** What a spawn needs beside its session. */
export type SandboxSpec = {
    /** The id of the lease of the machine. Recorded verbatim on the machine under
     *  `cortex/owner-workflow-id`, thus the reconciler maps a machine back to its
     *  lease. */
    leaseId: string;
    /** The workspace-relative directory of the exec records of the lease. */
    recordTail: string;
    /** Backend-specific extras carried through to the per-backend impl. */
    image?: string;
    extraEnv?: Record<string, string>;
    /** CPU/memory/GPU request for the sandbox machine. Required of every
     *  caller — `createSandboxClient` clamps it to cluster limits. */
    resources: ResourceSpec;
    /** Enforced read-only: provision with no read-write step mount, only the
     *  read-only analysis tree for generic read-only agents. */
    readOnly?: boolean;
    /** Workspace-relative path that becomes the one read-write mount, in place of
     *  the step directory and with no step subdirectories under it. Each segment
     *  passes the safe-id discipline of the step builder. Absent keeps the step
     *  mount, thus a run provisions exactly as before. A tail beside `readOnly` is
     *  a contradiction, and the mount builders refuse it. */
    writableTail?: string;
    /** The trees of the machine, from the view of its session at its creation. */
    readMounts: SandboxReadMounts;
    /** The answer of the gate `ConfirmStart` for this machine. */
    confirmStart?: () => ResultAsync<void, GateRefusal>;
};

/**
 * The trees of a sandbox: the own tree, read-only with its one write tail, and each tree beyond it, read-only. The
 * lease module decides them from the view of the session at the creation of each machine.
 */
export type SandboxReadMounts = {
    /** The host root of the own tree: the analysis, or the tree of the profile of an index root. */
    readonly ownRoot: string;
    /** Each index root to mount at `/project/{indexRootId}`: the host directory of its staged files, which exists. */
    readonly indexRoots: readonly { readonly indexRootId: string; readonly hostPath: string }[];
    /**
     * Each other analysis to mount at `/{analysisId}`, with the host root of its tree. The root holds the directory
     * `.sandbox`, thus the mount that hides it has a mountpoint.
     */
    readonly siblings: readonly { readonly analysisId: string; readonly hostPath: string }[];
    /** The volume of the host with the index roots, the siblings, and the stored outputs. With it, the two lists are empty. */
    readonly volume?: SandboxReadVolume;
};

/**
 * A volume of the host for one machine on Kubernetes, read-only. The writable folder and each local folder mount over
 * it, thus the volume holds a directory at each of their paths that lies below a mount. It shows no `.sandbox` of an
 * analysis, because the exec records are there.
 */
export type SandboxReadVolume = {
    readonly volume: Omit<V1Volume, "name">;
    /** `subPath` names a folder of the volume. The root of the volume has no mount. */
    readonly mounts: readonly { readonly mountPath: string; readonly subPath: string }[];
    /** Folders of the own tree, relative to its root, that mount from the session volume over the mounts. */
    readonly localFolders: readonly string[];
};

/**
 * The gate (`lib/hooks.ts`) that gives a machine its read volume. The sandbox module calls it before it makes the machine.
 * `leaseKey` stays the same for each machine of one consumer. `sandboxId` names the machine, and a rerun of the spawn
 * gives the same one. The label gate comes after this one, thus a machine that got a volume can still be refused.
 */
export type ResolveReadVolume = (machine: {
    readonly session: SpawnSession;
    readonly leaseKey: string;
    readonly sandboxId: string;
}) => ResultAsync<SandboxReadVolume, GateFailure>;

/**
 * The gate (`lib/hooks.ts`) that confirms that a machine can go on with its start, for example while the host still makes its
 * read volume. The Kubernetes backend calls it each 2 s until the machine runs. A failure removes the machine and ends the
 * start as a failure of `ResolveReadVolume` does. That gate begins a new try with the same `sandboxId`, thus this one must
 * not give the refusal of an earlier try.
 */
export type ConfirmStart = (machine: {
    readonly session: SpawnSession;
    readonly leaseKey: string;
    readonly sandboxId: string;
}) => ResultAsync<void, GateFailure>;

/**
 * The gate (`lib/hooks.ts`) that confirms that a command can run for its session. The sandbox module calls it before each
 * command, and each 30 s while the command runs. After an outage (`transient`), the command goes on and its output waits
 * for the next answer. Each other failure ends the command, and removes its machine.
 */
export type ConfirmAccess = (session: SpawnSession) => ResultAsync<void, GateFailure>;

/** The labels that the host adds to a sandbox. The harness stamps each one as the host gives it. */
export type SandboxLabels = Readonly<Record<string, string>>;

/**
 * The sandbox label hook of the host: a gate (`lib/hooks.ts`). The sandbox
 * client calls it at each spawn, on both backends, before it makes the step
 * tree and before it calls a backend.
 */
export type ResolveSandboxLabels = (session: RunSession) => ResultAsync<SandboxLabels, GateFailure>;

/**
 * The name of a sandbox machine. It comes from the workflow id of the method that
 * spawns the machine, thus a rerun of the spawn step adopts the machine of the
 * earlier attempt instead of a second one.
 */
export type SandboxIdentity = {
    /** `sbx-{run8}-{hash12}`. */
    sandboxId: string;
};

/**
 * A sandbox machine the backend is running that Cortex *manages*
 * (`app.kubernetes.io/managed-by=cortex`), enumerated by the reconciler.
 * `leaseId` is the id of its lease as given; null means that the machine records
 * no lease, and such a machine is removed only past a creation-time grace and
 * only when observably dead.
 */
export type ManagedSandbox = {
    sandboxId: string;
    leaseId: string | null;
    createdAtMs: number | null;
};

/**
 * Progress callback of `SandboxClient.exec`, called with each sandbox event in
 * sequence order. The exec awaits each call before it polls again.
 */
export type ExecEmit = (event: unknown) => void | Promise<void>;

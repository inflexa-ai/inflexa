/**
 * `ArtifactRegistry` — provenance-agnostic seam for external artifact
 * registration.
 *
 * The harness's `registerStepArtifacts` writes the items of the files of a step and
 * delegates external provenance registration to an injected `ArtifactRegistry`.
 * The seam input is the high-level step input; the result is a flat per-path
 * outcome. The seam deliberately mentions no host-managed vocabulary — a
 * trivial no-op adapter satisfies it just as well as a managed adapter.
 *
 * Adapters:
 *   - a managed provenance adapter (harness/compose/) — builds the structured
 *     payload and calls the host provenance ledger.
 *   - `createNoopArtifactRegistry` (the harness, this dir) — registers nothing
 *     externally; the items are the only record.
 */

import type { ProvReadRanges } from "@inflexa-ai/prov-kernel";
import type { ResultAsync } from "neverthrow";

import type { ArtifactManifestEntry } from "../schemas/artifact-manifest.js";
import type { ProvenanceCollector } from "../provenance/collector.js";
import type { AgentSession } from "../auth/types.js";
import type { GateFailure, NoticeFailure } from "../lib/hooks.js";

/** High-level input for registering one step's artifacts. */
export type ArtifactRegistrationInput = {
    /** Analysis resource ID. */
    resourceId: string;
    /** Workflow run ID. */
    runId: string;
    /** Step ID that produced the artifacts. */
    stepId: string;
    /** Artifact manifest from the sandbox runner. */
    artifacts: ArtifactManifestEntry[];
    /** Provenance collector with tracked inputs/outputs. */
    collector: ProvenanceCollector;
};

/** Step coordinates for a per-step artifact sync. */
export type ArtifactSyncInput = {
    /** Analysis resource ID. */
    resourceId: string;
    /** Workflow run ID. */
    runId: string;
    /** Step ID whose registered artifacts are synced. */
    stepId: string;
};

/**
 * Outcome of external registration. Flat per-path results — no provenance-model
 * vocabulary leaks across the seam.
 */
export type ExternalRegistrationResult = {
    /**
     * Artifacts the external registry accepted, with the external identity to
     * write back onto the item. `path` is the analysis-scoped path
     * (`runs/{runId}/{stepId}/...`) matching the item.
     */
    registered: Array<{ path: string; externalId: string }>;
    /** Per-path rejections (persistent — transient errors are retried inside the adapter). */
    failed: Array<{ path: string; error: string }>;
    /**
     * Number of rows the external registry rejected. Usually `failed.length`, but
     * an adapter may report a higher count when a single transport error rolls
     * back a whole batch (`failed` then carries one summary entry).
     */
    failedCount: number;
    /**
     * Files that the host did not store, and that do not fail the step. `path` is relative to the analysis, and `error`
     * is a short sentence for an agent. An entry can stand for a group of files, and its sentence then gives the count. The agents of the dependent steps and the run agent read each entry as a file
     * that is not stored, thus a file that is not missing has no place here. The harness keeps the first
     * {@link MAX_FILES_NOT_STORED}, and each text as one line with a limit.
     */
    notCounted?: ReadonlyArray<{ path: string; error: string }>;
};

/** The entries of `notCounted` that the harness keeps for one step. */
export const MAX_FILES_NOT_STORED = 100;

/** The characters that the harness keeps of the path and of the sentence of one such entry. */
export const NOT_STORED_PATH_MAX_CHARS = 500;
export const NOT_STORED_ERROR_MAX_CHARS = 300;

/** The step of a question to the registry. */
export type StepQuestion = ArtifactSyncInput & {
    /**
     * The start of the step on the clock of the file system of the analysis trees, in epoch milliseconds. A host that fixes
     * the versions of a step does not need it.
     */
    readonly startedAtFsMs: number;
};

/** The version of a file, opaque and compared for equality only, with its size. */
export type VersionOfFile = { readonly version: string; readonly size: number };

/** What the host knows about a path that a step tried to open. */
export type VersionRead =
    /** The version that the step could read. */
    | ({ readonly kind: "version" } & VersionOfFile)
    /** The step could not read a file at this path. A host that lost its record gives `unknown`. */
    | { readonly kind: "absent" }
    /** The host cannot say which version the step read. `now` is the version of the file now, when the host knows it. */
    | { readonly kind: "unknown"; readonly now?: VersionOfFile };

/** One file of an index root as a step received it. */
export type ReceivedFile = VersionOfFile & {
    readonly indexRootId: string;
    /** Below the index root. */
    readonly path: string;
    /** The parts that the step received, when it did not receive the whole file. With more than 10,000 spans, the log does not say the parts. */
    readonly ranges?: ProvReadRanges;
    /**
     * The digest of the bytes that the step received: `{scheme}:{hex}`. The host selects the scheme, a name of lowercase letters, digits,
     * and single hyphens. The value has 64 to 128 lowercase hex digits. The log says `none` for a digest of another form.
     */
    readonly digest?: string;
};

/** What the host recorded of the reads of a step. */
export type ReadsRecord =
    /** `isEndMissing`: the record has no end, thus the last reads can be absent. */
    | { readonly kind: "known"; readonly files: readonly ReceivedFile[]; readonly isEndMissing: boolean }
    /** The host has no correct record. `reason` is one word of `a-z`, `_`, and `-`, which goes into the provenance log. */
    | { readonly kind: "refused"; readonly reason: string };

/** A result of a step. The paths are below the folder of the step. */
export type StepResult = {
    readonly path: string;
    readonly size: number;
    /** The file of the same step that a link leads to. Its bytes are the bytes of the result. */
    readonly target?: string;
};

export type StepResults = {
    readonly files: readonly StepResult[];
    /** The files that the host cannot store. `path` is relative to the analysis, and `error` is a short sentence for an agent. */
    readonly notStored: ReadonlyArray<{ readonly path: string; readonly error: string }>;
};

export type ArtifactRegistry = {
    /**
     * The files of a step that are its results. The harness asks after the machine of the step is gone, and it looks
     * through no folder itself.
     */
    resultsOf(step: ArtifactSyncInput, session: AgentSession): ResultAsync<StepResults, GateFailure>;
    /**
     * The version of each path, in the order of the paths. A path is canonical: `/project/{indexRootId}/...` or
     * `/{analysisId}/...`. The list has no bound. A capture also names an open that failed.
     */
    versionsRead(step: StepQuestion, paths: readonly string[], session: AgentSession): ResultAsync<readonly VersionRead[], GateFailure>;
    /**
     * The files of the index roots that the machine of the step received. The harness asks after it released the machine, and only for
     * the provenance log. Absent on a host that keeps no record: then the log says so for each step.
     */
    readsOf?(step: ArtifactSyncInput, session: AgentSession): ResultAsync<ReadsRecord, GateFailure>;
    /**
     * Register one step's artifacts with the external provenance system.
     * Implementations MUST NOT touch the items — that
     * is the harness's responsibility, applied around this call. The `session` carries
     * the run credential an adapter needs to address the external system.
     *
     * A partial outcome is an `ok`, with the rejections in `failed`.
     */
    register(input: ArtifactRegistrationInput, session: AgentSession): ResultAsync<ExternalRegistrationResult, GateFailure>;
    /**
     * Push a step's registered artifacts to permanent storage. A no-op when the
     * adapter's bytes already live locally; the managed adapter uploads them.
     *
     * A notice (see `lib/hooks.ts`): an `err` is logged and does not fail the
     * step. The rows stay unsynced, thus a later sync of the step selects them
     * again.
     */
    sync(input: ArtifactSyncInput, session: AgentSession): ResultAsync<void, NoticeFailure>;
};

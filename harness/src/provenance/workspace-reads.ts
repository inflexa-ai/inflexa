/**
 * The lineage of the workspace reads of a step agent.
 *
 * `read_file`, `grep`, `read_file_regions`, `read_table`, `read_pdf`, and `list_archive` read on the host, outside each sandbox exec, thus no exec frame names
 * their reads. A tool puts its reads into its call record, and its `foldCallRecord` gives them to the collector of the step.
 * Thus a replay, which runs no `execute`, rebuilds the same inputs.
 */

import { createNoopLogger } from "../lib/console-logger.js";
import { computeSha256 } from "../lib/fs-helpers.js";
import type { Logger } from "../lib/logger.js";
import type { ReadableFile } from "../workspace/read-access.js";
import type { ProvenanceCollector } from "./collector.js";
import { projectFileHash } from "./types.js";

/**
 * One file whose content a read tool gave to the agent. `path` is relative to the own tree, or the canonical path of a
 * read under another root (`/project/{sourceId}/...`, `/{siblingId}/...`). `hash` names the version of a file of the
 * project, or it is the SHA-256 of a whole file of an analysis. It is `null` when the tool held only a part of such a file.
 */
export type WorkspaceRead = {
    readonly path: string;
    readonly hash: string | null;
    readonly size?: number;
    /** The version of the file at the read, and the size of the whole file. Absent in a record from before the provenance log. */
    readonly read?: { readonly version: string; readonly size: number };
};

/** The call record of a read tool. */
export type WorkspaceReadRecord = { readonly reads: readonly WorkspaceRead[] };

export type WorkspaceReadLineage = {
    /** The read of a decided target of the read seam. `wholeFile` is the bytes of the whole file, or `null` for a part. */
    readOf(file: Pick<ReadableFile, "target" | "version" | "size">, wholeFile: Buffer | null): WorkspaceRead;
    /** Track the reads of one call in the collector of the step. */
    track(reads: readonly WorkspaceRead[]): void;
};

export type WorkspaceReadLineageDeps = {
    readonly collector: ProvenanceCollector;
    readonly analysisId: string;
    readonly logger?: Logger;
};

export function createWorkspaceReadLineage(deps: WorkspaceReadLineageDeps): WorkspaceReadLineage {
    const { collector, analysisId } = deps;
    // The mount root of `execute_command`, thus a file that an exec and a read tool read is one input.
    const mountRoot = `/${analysisId}`;
    const logger = (deps.logger ?? createNoopLogger()).named("workspace-reads");
    return {
        readOf({ target, version, size: fileSize }, wholeFile) {
            // The read of another root keeps its canonical path, thus the collector can classify it by its root.
            const path = target.root.kind === "own" ? target.relative : target.canonical;
            const size = wholeFile?.byteLength;
            const read = { version, size: fileSize };
            if (target.root.kind === "index_root") return { path, hash: projectFileHash(version), size, read };
            return wholeFile === null ? { path, hash: null, read } : { path, hash: computeSha256(wholeFile), size, read };
        },
        track(reads) {
            for (const read of reads) {
                collector.recordAct({ kind: "tool_read", path: read.path, version: read.read?.version ?? null, size: read.read?.size ?? null });
                const content = read.hash === null ? null : { hash: read.hash, size: read.size };
                if (collector.trackToolRead(mountRoot, read.path, content) !== null) continue;
                if (collector.claimRefusalNarration(read.path)) logger.warn("refusing lineage edge to an undeclared same-run path", { path: read.path });
            }
        },
    };
}

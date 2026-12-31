/**
 * The lineage of the workspace reads of a step agent.
 *
 * `read_file`, `grep`, `read_file_regions`, `read_table`, `read_pdf`, and `list_archive` read on the host, outside each sandbox exec, thus no exec frame names
 * their reads. A tool puts its reads into its call record, and its `foldCallRecord` gives them to the collector of the step.
 * Thus a replay, which runs no `execute`, rebuilds the same inputs.
 */

import type { ProvReadFacts } from "@inflexa-ai/prov-kernel";
import { z } from "zod";

import { createNoopLogger } from "../lib/console-logger.js";
import type { Logger } from "../lib/logger.js";
import type { ReadableFile, ReadTarget } from "../workspace/read-access.js";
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
    readonly read?: { readonly version: string; readonly size: number; readonly part?: ReadPart };
};

/** What a tool got of the bytes of a file. No range with a digest: the whole file. Neither: nobody in the harness had the bytes. */
export type ReadPart = Pick<ProvReadFacts, "ranges" | "digest">;

/** The SHA-256 of a whole file. A part of a file has another digest, which says nothing about the file. */
export const wholeDigestOf = (part: ReadPart | undefined): string | undefined => (part?.ranges === undefined ? part?.digest : undefined);

/** What the provenance log needs of a read. A read with no `read` is of a tool that knows no version, thus the log has it with a reason. */
export type ReadOfCall = Pick<WorkspaceRead, "path" | "read">;

const RangesSchema = z.object({ unit: z.enum(["bytes", "pages"]), spans: z.array(z.tuple([z.number(), z.number()])).readonly() });

export const ReadOfCallSchema = z.object({
    path: z.string(),
    read: z
        .object({
            version: z.string(),
            size: z.number(),
            part: z.object({ ranges: RangesSchema.optional(), digest: z.string().optional() }).optional(),
        })
        .optional(),
}) satisfies z.ZodType<ReadOfCall>;

/** The path of a file in a read: relative to the own tree, or canonical under another root, thus the collector can classify it by its root. */
export function readPathOf({ root, relative, canonical }: ReadTarget): string {
    return root.kind === "own" ? relative : canonical;
}

/** The read of a file that a tool opened. `isWhole`: the tool gave the content of the whole file, and not a window of its lines. */
export function workspaceReadOf(
    { target, version, size, part }: Pick<ReadableFile, "target" | "version" | "size"> & { readonly part: ReadPart },
    isWhole: boolean,
): WorkspaceRead {
    const hash = target.root.kind === "index_root" ? projectFileHash(version) : isWhole ? (part.digest ?? null) : null;
    return { path: readPathOf(target), hash, size: isWhole ? size : undefined, read: { version, size, part } };
}

/** The call record of a read tool. */
export type WorkspaceReadRecord = { readonly reads: readonly WorkspaceRead[] };

export type WorkspaceReadLineage = {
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
        track(reads) {
            for (const read of reads) {
                const { path, hash, read: { version, size, part } = {} } = read;
                collector.recordAct({ kind: "tool_read", path, version: version ?? null, size: size ?? null, digest: wholeDigestOf(part) ?? null });
                const content = hash === null ? null : { hash, size: read.size };
                if (collector.trackToolRead(mountRoot, path, content) !== null) continue;
                if (collector.claimRefusalNarration(path)) logger.warn("refusing lineage edge to an undeclared same-run path", { path });
            }
        },
    };
}

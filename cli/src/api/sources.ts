import type { SourceRule } from "../types/source.ts";
import type { ListEnvelope } from "./common.ts";
import type { UsageTotals } from "./usage.ts";

/**
 * The state of a source in the channel of the server:
 *
 * - `staging` — the source waits for its first pass, or a pass runs. `total` is the file count of the last pass, or
 *   `null` before the first pass, because a walk that streams knows no count until it ends.
 * - `ready` — the last pass staged the source.
 * - `refused` — a source rule refuses the source. It stages nothing and mounts nothing.
 */
export type SourceStateView = { kind: "staging"; done: number; total: number | null } | { kind: "ready" } | { kind: "refused"; rule: SourceRule };

/** A source of a project on the wire, in the order of its attach to the project, newest first. */
export type SourceView = {
    id: string;
    /** The canonical real path of the folder or the file. */
    path: string;
    isDir: boolean;
    /** The first attach of the source to this project. ISO 8601. */
    attachedAt: string;
    state: SourceStateView;
    /** The bytes that the last pass staged. `0` before the first pass. */
    stagedBytes: number;
    /** True when the staged bytes pass 500 GB. The source is staged in each case. */
    sizeAlert: boolean;
    /** The counts of the report of the last pass, or `null` before the first pass. The pass owns the names of the counts. */
    lastPassCounts: Record<string, number> | null;
    /** The model cost of the profiles of the source. Absent when the read of the usage failed. */
    usage?: UsageTotals;
};

/** The body of `GET /api/v1/projects/:projectId/sources`. Above `mountLimit` sources, only the newest `mountLimit` sources mount in a sandbox. */
export type SourceList = ListEnvelope<"sources", SourceView> & { mountLimit: number };

/** The body of `GET /api/v1/projects/:projectId/sources/:sourceId`: the source with the whole report of its last pass. */
export type SourceDetail = SourceView & {
    /** The report of the last pass, or `null` before the first pass. The pass owns its shape. */
    lastPass: Record<string, unknown> | null;
};

/** The body of `POST /api/v1/projects/:projectId/sources` and of its clone probe: absolute paths. */
export type SourcePathsRequest = {
    paths: string[];
};

/** A source that an attach wrote: a new source, or a source that the project or another project held already. */
export type AttachedSourceView = {
    id: string;
    path: string;
    isDir: boolean;
};

/** The body of a `POST /api/v1/projects/:projectId/sources` response. */
export type AttachSourcesResponse = {
    attached: AttachedSourceView[];
    /** Present when staging will copy a new source, because the sources dir cannot clone it. */
    copyWarning?: string;
};

/** The body of a `DELETE /api/v1/projects/:projectId/sources/:sourceId` response. */
export type DetachSourceResponse = {
    detached: true;
};

/** The reason of a refusal by `rule`, for a person, as the end of a sentence about the path. */
export function describeSourceRule(rule: SourceRule): string {
    switch (rule) {
        case "dot_segment":
            return "a folder or file whose name starts with a dot cannot be a source.";
        case "unresolved":
            return "the path does not exist or cannot be read.";
        case "root_or_home":
            return "the root folder, the home folder, or a folder that holds the home folder cannot be a source. Name a folder inside it.";
        case "protected_folder":
            return "the data folder and the config folder of Inflexa cannot be a source, nor hold one, nor be inside one.";
        case "not_real_path":
            return "the path goes through a link. Name the real path.";
        default: {
            const exhaustive: never = rule;
            throw new Error(`unhandled source rule: ${JSON.stringify(exhaustive)}`);
        }
    }
}

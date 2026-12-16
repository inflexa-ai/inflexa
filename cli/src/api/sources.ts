import type { SourceRule } from "../types/source.ts";
import type { ListEnvelope } from "./common.ts";
import type { UsageTotals } from "./usage.ts";

/** What started a pass: the attach of the source, a refresh that a person asked for, or the open of an analysis chat. */
export type PassCause = "attach" | "refresh" | "chat_open";

/** Why the last pass found the source not reachable. It kept each staged file and its record. {@link describeUnreachable} gives the text. */
export const UNREACHABLE_REASONS = ["absent", "empty", "unreadable", "kind_changed"] as const;

/** A reason of {@link UNREACHABLE_REASONS}. */
export type UnreachableReason = (typeof UNREACHABLE_REASONS)[number];

/** Why a pass left an entry of a source out, or did not record a file of it. {@link describePassReason} gives the text. */
export const PASS_REASONS = [
    "dot",
    "link",
    "noise",
    "quarantined",
    "protected",
    "special",
    "unreadable",
    "name",
    "path_rule",
    "unstable",
    "copy_failed",
] as const;

/** A reason of {@link PASS_REASONS}. */
export type PassReason = (typeof PASS_REASONS)[number];

/**
 * The counts of a pass: `files` regular files found, `staged` copied, `unchanged` with an equal version tag, `removed`
 * staged files whose file went, `kept` records of unreadable entries, and the count of each reason.
 */
export type PassCounts = { files: number; staged: number; unchanged: number; removed: number; kept: number } & Partial<Record<PassReason, number>>;

/** The report of the last pass of a source in the channel of the server. A restart keeps it. */
export type PassReport = {
    cause: PassCause;
    /** ISO 8601. */
    endedAt: string;
    /** `null` when the source was reachable. */
    unreachable: UnreachableReason | null;
    counts: PassCounts;
    /** At most 100 paths of each reason, relative to the source. A link gives `<path> -> <target>`. */
    paths: Partial<Record<PassReason, string[]>>;
};

/**
 * The state of a source in the channel of the server:
 *
 * - `staging` — the source waits for its first pass, or a pass runs. `total` is the file count of the last pass, or
 *   `null` before the first pass, because a walk that streams knows no count until it ends.
 * - `ready` — the last pass staged the source.
 * - `unreachable` — the last pass found the source not reachable, and kept its staged files.
 * - `refused` — a source rule refuses the source. It stages nothing and mounts nothing.
 */
export type SourceStateView =
    | { kind: "staging"; done: number; total: number | null }
    | { kind: "ready" }
    | { kind: "unreachable"; reason: UnreachableReason }
    | { kind: "refused"; rule: SourceRule };

/** The staged bytes past which a source view gives `sizeAlert`: 500 GB. */
export const SIZE_ALERT_BYTES = 500 * 1000 ** 3;

/** The profile of a source in the ledger of the harness. */
export type SourceProfileView = {
    status: "pending" | "running" | "completed" | "failed";
    /** The reason of a `failed` profile, else `null`. */
    error: string | null;
    /** ISO 8601, or `null` before the end of the profile. */
    completedAt: string | null;
};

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
    /** The profile of the source, or `null` when the harness holds none. Absent when the runtime is not ready or the read failed. */
    profile?: SourceProfileView | null;
    /** True while the server holds work of the source that the ledger of the harness does not show yet: a pass that waits or runs, or a profile trigger that waits. */
    workPending: boolean;
};

/** The body of `GET /api/v1/projects/:projectId/sources`. Above `mountLimit` sources, only the newest `mountLimit` sources mount in a sandbox. */
export type SourceList = ListEnvelope<"sources", SourceView> & { mountLimit: number };

/** The body of `GET /api/v1/projects/:projectId/sources/:sourceId`: the source with the whole report of its last pass. */
export type SourceDetail = SourceView & {
    /** The report of the last pass, or `null` before the first pass. */
    lastPass: PassReport | null;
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
        case "path_rule":
            return "the path is longer than 1024 bytes, or holds a control character, a separator, a bidi format character, a byte order mark, or a backslash.";
        default: {
            const exhaustive: never = rule;
            throw new Error(`unhandled source rule: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** Why a source is not reachable, for a person, as a sentence. */
export function describeUnreachable(reason: UnreachableReason): string {
    switch (reason) {
        case "absent":
            return "The path is not there, for example on a disk that is not connected. The staged files stay.";
        case "empty":
            return "The folder is empty, for example the mount point of a disk that is not mounted. The staged files stay.";
        case "unreadable":
            return "The server cannot read the path. The staged files stay.";
        case "kind_changed":
            return "The path changed from a folder to a file, or from a file to a folder. Attach the path again to change the source.";
        default: {
            const exhaustive: never = reason;
            throw new Error(`unhandled unreachable reason: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** Why a pass left the entries of `reason` out, for a person, as a sentence. */
export function describePassReason(reason: PassReason): string {
    switch (reason) {
        case "dot":
            return "The name starts with a dot.";
        case "link":
            return "A symbolic link is not staged. Name the target of the link as a source to stage it.";
        case "noise":
            return "A folder of tools and caches, for example node_modules or the work folder of Nextflow.";
        case "quarantined":
            return "A junk or partial file, for example ._counts.csv or reads.bam.part.";
        case "protected":
            return "A mount of the home folder, of a folder above it, or of a folder of Inflexa.";
        case "special":
            return "A named pipe, a socket, or a device.";
        case "unreadable":
            return "The server cannot read the entry. Its staged copy stays.";
        case "name":
            return "The name is not valid UTF-8.";
        case "path_rule":
            return "The path is longer than 1024 bytes, or holds a control character, a separator, a bidi format character, a byte order mark, or a backslash.";
        case "unstable":
            return "The file changed during each copy. Stop the program that writes it, then refresh the source.";
        case "copy_failed":
            return "The copy of the file failed. The server log names the cause.";
        default: {
            const exhaustive: never = reason;
            throw new Error(`unhandled pass reason: ${JSON.stringify(exhaustive)}`);
        }
    }
}

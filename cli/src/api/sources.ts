import type { SourceKind, SourceRule } from "../types/source.ts";
import type { ListEnvelope } from "./common.ts";
import type { UsageTotals } from "./usage.ts";

/** What started a pass: the add or the remove of an item, a refresh that a person asked for, or the open of an analysis chat. */
export type PassCause = "add" | "remove" | "refresh" | "chat_open";

/** Why the last pass found an item not reachable. It kept each staged file of the item and its record. {@link describeUnreachable} gives the text. */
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
    "case_clash",
    "unstable",
    "copy_failed",
    "uncopied",
] as const;

/** A reason of {@link PASS_REASONS}. */
export type PassReason = (typeof PASS_REASONS)[number];

/**
 * The counts of a pass: `files` regular files found, `staged` linked or copied, `unchanged` with an equal version tag,
 * `removed` staged files whose file went, `kept` records of unreadable entries and of unreachable items, `copied` and
 * `copiedBytes` the staged files that are a copy and not a link (the unchanged ones too), and the count of each reason.
 */
export type PassCounts = {
    files: number;
    staged: number;
    unchanged: number;
    removed: number;
    kept: number;
    copied: number;
    copiedBytes: number;
} & Partial<Record<PassReason, number>>;

/** The report of the last pass of a source. A restart keeps it. The state of each item is in the item list, not here. */
export type PassReport = {
    cause: PassCause;
    /** ISO 8601. */
    endedAt: string;
    counts: PassCounts;
    /** At most 100 paths of each reason, relative to the source. A link gives `<path> -> <target>`. */
    paths: Partial<Record<PassReason, string[]>>;
};

/**
 * The state of a source:
 *
 * - `staging` — the source waits for its first pass, or a pass runs. `total` is the file count of the last pass, or
 *   `null` before the first pass, because a walk that streams knows no count until it ends.
 * - `ready` — the last pass ended. Each item has its own state.
 */
export type SourceStateView = { kind: "staging"; done: number; total: number | null } | { kind: "ready" };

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

/** The Local files source of a project on the wire. Its items are in their own list. */
export type SourceView = {
    id: string;
    kind: SourceKind;
    /** The name of the kind: `Local files`. */
    name: string;
    state: SourceStateView;
    /** The live items of the source. */
    itemCount: number;
    /** The files that the last pass staged or kept with a hash. `0` before the first pass. */
    stagedFiles: number;
    /** The bytes that the last pass staged. `0` before the first pass. */
    stagedBytes: number;
    /** True when the staged bytes pass 500 GB. The source is staged in each case. */
    sizeAlert: boolean;
    /** Present while the report of the last pass counts a staged copy: staging copied files that it could not link. */
    copyWarning: string | null;
    /** The counts of the report of the last pass, or `null` before the first pass. The pass owns the names of the counts. */
    lastPassCounts: Record<string, number> | null;
    /** The model cost of the profiles of the source. Absent when the read of the usage failed. */
    usage?: UsageTotals;
    /** The profile of the source, or `null` when the harness holds none. Absent when the runtime is not ready or the read failed. */
    profile?: SourceProfileView | null;
    /** True while the server holds work of the source that the ledger of the harness does not show yet: a pass that waits or runs, or a profile trigger that waits. */
    workPending: boolean;
};

/** The body of `GET /api/v1/projects/:projectId/sources`: the sources of the project, with no items. */
export type SourceList = ListEnvelope<"sources", SourceView>;

/** The body of `POST /api/v1/projects/:projectId/sources/:sourceId/refresh`: the source with the whole report of its last pass. */
export type SourceDetail = SourceView & {
    /** The report of the last pass, or `null` before the first pass. */
    lastPass: PassReport | null;
};

/**
 * The state of an item: from its last pass, or from the rules that read no disk before its first pass.
 *
 * - `new` — no pass yet, and no string rule refuses it.
 * - `ready` — the last pass staged the item, with its counts.
 * - `unreachable` — the last pass found the item not reachable, and kept its staged files.
 * - `refused` — a source rule refuses the item. It stages nothing.
 */
export type ItemStateView =
    | { kind: "new" }
    | {
          kind: "ready";
          stagedFiles: number;
          stagedBytes: number;
          skippedFiles: number;
          refusedFiles: number;
          /** The files that the last pass could not link and did not copy, because no add permitted a copy. */
          uncopiedFiles: number;
      }
    | { kind: "unreachable"; reason: UnreachableReason }
    | { kind: "refused"; rule: SourceRule };

/** An item of the Local files source on the wire. */
export type ItemView = {
    id: string;
    /** The name of the item in the staged tree: `files/{entry}`. It never changes. */
    entry: string;
    /** The canonical real path of the folder or the file. */
    path: string;
    isDir: boolean;
    /** True for the project folder, which no person adds and no remove takes. */
    standing: boolean;
    state: ItemStateView;
};

/** The body of `GET /api/v1/projects/:projectId/sources/:sourceId/items`: the items in the order of their entries. */
export type ItemList = ListEnvelope<"items", ItemView>;

/** The body of `POST /api/v1/projects/:projectId/sources` and of its link probe: absolute paths. */
export type SourcePathsRequest = {
    paths: string[];
};

/** An item that an add wrote: a new item, or an item that the source held already, with its entry. */
export type AddedItemView = {
    id: string;
    path: string;
    entry: string;
    isDir: boolean;
};

/** The body of a `POST /api/v1/projects/:projectId/sources` response. */
export type AddItemsResponse = {
    /** The Local files source of the project, which the first add made. */
    sourceId: string;
    items: AddedItemView[];
    /** Present when staging will copy a new item, because the sources dir cannot link it or it is on another device. */
    copyWarning?: string;
};

/** The body of a `DELETE /api/v1/projects/:projectId/sources/:sourceId/items/:itemId` response. */
export type RemoveItemResponse = {
    removed: true;
};

/** The notice of the symbolic links that the last pass left out, or `null` when it left out none. */
export function linkNoticeOf(counts: Readonly<Record<string, number>> | null): string | null {
    const links = counts?.link ?? 0;
    if (links === 0) return null;
    return (
        `${links} ${links === 1 ? "link" : "links"} left out. If a link leads outside its folder, add the folder or file that it leads to. ` +
        "If it leads inside, its files are already there, under their own folder."
    );
}

/** The reason of a refusal by `rule`, for a person, as the end of a sentence about the path. */
export function describeSourceRule(rule: SourceRule): string {
    switch (rule) {
        case "dot_segment":
            return "a folder or file whose name starts with a dot cannot be added.";
        case "unresolved":
            return "the path does not exist or cannot be read.";
        case "root_or_home":
            return "the root folder, the home folder, or a folder that holds the home folder cannot be added. Name a folder inside it.";
        case "protected_folder":
            return "the data folder and the config folder of Inflexa cannot be added, nor a folder that holds one or is inside one.";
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
            return "The path changed from a folder to a file, or from a file to a folder. Add the path again to change the item.";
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
            return "A symbolic link is not staged. If it leads outside its folder, add its target. If it leads inside, its files are already there, under their own folder.";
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
        case "case_clash":
            return "Another name of the folder differs only in case or in the Unicode form, and the staged tree keeps one of them.";
        case "unstable":
            return "The file changed during each copy. Stop the program that writes it, then refresh the source.";
        case "copy_failed":
            return "The copy of the file failed. The server log names the cause.";
        case "uncopied":
            return "Staging could not link the file, and the item has no consent to a copy. Add the item again, and continue after the copy warning.";
        default: {
            const exhaustive: never = reason;
            throw new Error(`unhandled pass reason: ${JSON.stringify(exhaustive)}`);
        }
    }
}

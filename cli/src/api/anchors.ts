import type { BusyReason } from "./analyses.ts";

/** The body of `POST /api/v1/anchors/repair`. */
export type RepairAnchorRequest = {
    /** The absolute folder that holds the `.inflexa/id` marker. */
    path: string;
};

/** The body of a `POST /api/v1/anchors/repair` response. `unchanged`: the anchor already pointed at `after`. */
export type RepairAnchorResponse = {
    outcome: "repaired" | "unchanged";
    anchorId: string;
    before: string;
    after: string;
};

/** The body of `POST /api/v1/anchors/new-identity`. */
export type NewIdentityRequest = {
    /** The absolute folder of the copy, which holds the `.inflexa/id` marker of its original. */
    path: string;
};

/** The body of a `POST /api/v1/anchors/new-identity` response: the copy at `path` has the new anchor `anchorId`, and `original` keeps `previousAnchorId`. */
export type NewIdentityResponse = {
    anchorId: string;
    previousAnchorId: string;
    path: string;
    original: string;
};

/**
 * The body of `POST /api/v1/anchors/relocate`: one tracked folder (`fromPath`, `toPath`), or each anchor
 * under a moved tree (`from`, `to`). Each path is absolute. With `dryRun`, the server changes nothing and
 * gives what the call would do.
 */
export type RelocateAnchorRequest = ({ fromPath: string; toPath: string } | { from: string; to: string }) & {
    dryRun?: boolean;
};

/** One anchor that a relocation points at a new path. */
export type RelocatedAnchorView = {
    anchorId: string;
    before: string;
    after: string;
};

/**
 * Why a repair or a relocate must wait, in `details.reasons` of its 409 `busy`: a {@link BusyReason}, or `profile`, a profile
 * of the files of a project that runs.
 */
export type FolderBusyReason = BusyReason | "profile";

/** The body of a `POST /api/v1/anchors/relocate` response. */
export type RelocateAnchorResponse = {
    dryRun: boolean;
    relocated: RelocatedAnchorView[];
    /** The items at or under the old path that the relocation moved, or would move in a dry run. */
    items: number;
    /** One folder only: the target holds no marker of the anchor, although the anchor wrote one. */
    markerMissing: boolean;
};

/** The body of `POST /api/v1/anchors/prune`. */
export type PruneAnchorsRequest = {
    /** Give the dead anchors and change nothing. */
    dryRun?: boolean;
    /** Prune only these anchors, for example the ones that a dry run showed. Each one must still be dead. */
    anchorIds?: string[];
    /** The warnings that the person saw and accepts. The prune keeps each anchor that has another warning. */
    accepted?: AcceptedWarnings[];
    /** The absolute folder of the client. The search for a moved anchor folder starts there, not in the folder of the server. */
    cwd?: string;
};

/**
 * A place of the disk that gave no clear answer. `no_answer`: it did not answer in the limit of time. `unreadable`: the
 * server cannot read it, or its marker is damaged. `drive`: it can be the place of a drive that is not connected.
 */
export type UnclearPlace = { path: string; reason: "no_answer" | "unreadable" | "drive" };

/** The {@link DeadAnchorView.warnings} of one anchor that the person accepts. */
export type AcceptedWarnings = { anchorId: string; warnings: UnclearPlace[] };

/** An anchor whose folder is gone and that no reconciliation can find again. */
export type DeadAnchorView = {
    anchorId: string;
    path: string;
    analysisCount: number;
    /** The places where the folder can still be. Absent when each place gave a clear answer. */
    warnings?: UnclearPlace[];
};

/**
 * An anchor that the prune kept, because its recorded folder gave no clear answer, or because the request does not accept
 * its warnings. `places` names what gave no clear answer.
 */
export type KeptAnchorView = {
    anchorId: string;
    path: string;
    places: UnclearPlace[];
};

/** A dead anchor that the prune kept, because work holds one of its analyses. */
export type SkippedAnchorView = {
    anchorId: string;
    analysisId: string;
    reasons: BusyReason[];
};

/** The history of a pruned analysis, which stays in the data folder of the CLI. */
export type PrunedHistoryView = {
    analysisId: string;
    path: string;
    /** The history is possibly not complete. A text file in the folder has the reason. */
    hasGaps: boolean;
};

/** The body of a `POST /api/v1/anchors/prune` response. */
export type PruneAnchorsResponse = {
    dryRun: boolean;
    /** The dead anchors that the request selected. */
    dead: DeadAnchorView[];
    /** The ids of the pruned anchors. Empty for a dry run. */
    pruned: string[];
    skipped: SkippedAnchorView[];
    /** Absent when the prune kept no anchor for an unclear place. */
    kept?: KeptAnchorView[];
    /** The analyses whose stored conversations and run history the prune erased. */
    purged: number;
    /** Absent for a dry run. */
    histories?: PrunedHistoryView[];
};

/**
 * The way forward for a folder whose original cannot be read. The form with `--from` matches the recorded path as text. The
 * form with two folders reads the real path of the original first, thus it can wait for a drive with no end.
 */
export function describeUnverifiedFolder({ dir, original }: { readonly dir: string; readonly original: string }): string {
    return `${dir} holds the marker of ${original}, which cannot be read now, thus it can be a copy or a move. Connect its drive or make it readable, then try again. If the folder moved, run \`inflexa relocate --from <old> --to <new>\` with these two paths.`;
}

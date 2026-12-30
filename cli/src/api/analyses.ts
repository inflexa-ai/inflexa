import type { ListEnvelope } from "./common.ts";
import type { ProjectView } from "./projects.ts";
import type { AddedItemView } from "./sources.ts";
import type { RunStatus } from "./runs.ts";
import type { UsageTotals } from "./usage.ts";

/** An analysis on the wire. Timestamps are ISO 8601. */
export type AnalysisView = {
    id: string;
    createdAt: string;
    updatedAt: string;
    name: string;
    /** Unique within the anchor. It keys the workspace folder `<anchor>/.inflexa/analyses/<slug>`. */
    slug: string;
    anchorId: string;
    projectId: string;
};

/** The order of `GET /api/v1/analyses`: `activity` is the time of the newest activity, `created` is the creation time. Both are newest first. */
export type AnalysisSort = "activity" | "created";

/** The newest run of an analysis of the list. */
export type AnalysisLatestRun = {
    runId: string;
    status: RunStatus;
    /** The title of the plan of the run. `null` when the run has no title. */
    planTitle: string | null;
    /** The step rows of the run in the status `completed`. */
    doneSteps: number;
    /** All step rows of the run, the synthesis row included. */
    totalSteps: number;
    startedAt: string;
    completedAt: string | null;
};

/**
 * An analysis of the list, with its folder, its recorded LLM usage, and its summary. `latestRun`
 * and `pendingAsks` come from the runtime, thus they are `null` until the server is `ready`, and `null` for a
 * read that failed. Each field is required, so the shape of an item does not depend on the phase.
 */
export type AnalysisSummary = AnalysisView & {
    /** The last known path of the anchor folder, not reconciled. `null` when the anchor row is gone. */
    anchorPath: string | null;
    /** Absent when the ledger read failed: a list with no figures is better than no list. */
    usage?: UsageTotals;
    /** The time of the newest activity: a row change, a turn, an applied ask answer, or a run start or end. */
    lastActivityAt: string;
    /** `true` when the cached anchor path exists on disk at the request. */
    folderPresent: boolean;
    /** `null` when the analysis has no run, or the runs could not be read. */
    latestRun: AnalysisLatestRun | null;
    /** The count of the pending asks of the analysis. `null` while the runtime is not ready, or when the read failed. */
    pendingAsks: number | null;
    /** What `GET {A}` gives for the same state of the server. Empty when the workspace folder can move. */
    busy: BusyReason[];
};

/** The body of `GET /api/v1/analyses`, in the order of its `sort` query value (default `created`). */
export type AnalysisList = ListEnvelope<"analyses", AnalysisSummary>;

/** The home folder of an analysis. */
export type AnchorView = {
    id: string;
    /** The live path after the reconciliation of the request. `null` when the folder cannot be located. */
    path: string | null;
    /** The last known path, kept when the folder cannot be located. */
    cachedPath: string;
    /** `false` when the folder was not writable at its first sighting, thus it has no `.inflexa/id` marker. */
    markerWritten: boolean;
};

/**
 * Why the workspace folder of an analysis must not move or be retired now:
 *
 * - `chat_turn` — a chat turn of the analysis, or of an analysis of its project for a delete, runs or waits in a pause.
 * - `run` — a run has a live durable workflow.
 * - `run_state_unreadable` — the run ledger or the workflow status cannot be read, thus the folder cannot be shown idle.
 */
export type BusyReason = "chat_turn" | "run" | "run_state_unreadable";

/** The end of a sentence that starts "Cannot X while …", for each {@link BusyReason}. */
export function describeBusyReason(reason: BusyReason): string {
    switch (reason) {
        case "chat_turn":
            return "a chat turn is running or paused";
        case "run":
            return "a run is in flight";
        case "run_state_unreadable":
            return "the run ledger is unreadable, so the workspace cannot be confirmed idle";
        default: {
            const exhaustive: never = reason;
            throw new Error(`unhandled busy reason: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** One analysis with its scope: the body of `GET {A}`, `POST /api/v1/analyses`, and `PATCH {A}`. */
export type AnalysisDetail = AnalysisView & {
    project: ProjectView;
    /** `null` when the anchor row is gone. */
    anchor: AnchorView | null;
    /** The workspace folder `<anchor>/.inflexa/analyses/<slug>`. `null` when the anchor folder cannot be located or is not writable. */
    outputDir: string | null;
    /** The count of the live items of the Local files source of the project of the analysis. */
    itemCount: number;
    /** Empty when the workspace folder can move. */
    busy: BusyReason[];
};

/** The body of `POST /api/v1/analyses`. The server validates the name. */
export type CreateAnalysisRequest = {
    /** Absent: the first free `Untitled analysis` name of the project. The analysis then takes the name of its goal one time. */
    name?: string;
    /**
     * The absolute path of the folder that becomes the anchor of the analysis. It must be writable. Absent: the home
     * folder of the project, else the folder of its newest analysis, else a new folder of the project in `~/Inflexa`,
     * whose path is in `anchor.path` of the answer.
     */
    folder?: string;
    /** A project by id or by name. Absent: the project of the folder, else a new project of the folder. */
    project?: string;
    /** Absolute paths that become items of the Local files source of the project. */
    sources?: string[];
    /**
     * The consent of the person to a copy: the `copyPaths` of the link probe, sent only after the person saw its copy
     * warning. When it does not name each path of the warning, the creation gives 409 `conflict` with a
     * {@link LinkProbeResult} in its details.
     */
    copy?: string[];
};

/** The body of a `POST /api/v1/analyses` response (201). */
export type CreateAnalysisResponse = AnalysisDetail & {
    /** `true` when the creation made the project of the analysis: the folder had no project. */
    projectCreated: boolean;
    /** The Local files source of the project, or `null` when the creation added no item to a project with no source. */
    sourceId: string | null;
    /** The items that the creation added to the Local files source, with their real paths and entries. */
    items: AddedItemView[];
    /** Present when staging will copy a new item, because the sources dir cannot link it, or it is on another device. */
    copyWarning?: string;
};

/**
 * The body of `PATCH {A}`. A rename changes only the name. A change of the project gives 409 `busy` while the
 * analysis has work, and 409 `other_file_system` when the project holds an analysis on another file system.
 */
export type UpdateAnalysisRequest = {
    name?: string;
    /** A project by id or by name. */
    project?: string;
};

/** The body of a `PATCH {A}` response. */
export type UpdateAnalysisResponse = AnalysisDetail;

/** What `DELETE {A}` does with the workspace folder: `keep` moves it to `.inflexa/analyses_archived/`, `delete` removes it. */
export type WorkspaceDisposalMode = "keep" | "delete";

/** The provenance export that `DELETE {A}` writes into a kept workspace folder before it moves the folder. */
export type DeleteExportFormat = "none" | "prov-json" | "prov-n";

/**
 * What happened to the workspace folder of a deleted analysis. `absent`: no folder existed, or its anchor folder is gone.
 * `left`: the person deleted the analysis without its folder, which could not be reached. Only a delete with `folder=lost` gives it.
 */
export type WorkspaceDisposalView = { kind: "archived"; path: string } | { kind: "deleted"; path: string } | { kind: "absent" } | { kind: "left" };

/**
 * The `details` of the 409 `conflict` of `DELETE {A}` for a folder that cannot be reached. Nothing was deleted. When the person
 * says that the folder is lost, a second delete with `folder=lost` deletes the analysis without it.
 */
export type DeleteConflict = { reason: "folder_unreachable" };

/**
 * The provenance export of a delete:
 *
 * - `none` — no export was asked for, or no workspace folder existed to hold one.
 * - `written` — the document and its attestation are in the kept folder.
 * - `written_unflushed` — written, but the recorder flush before it failed, thus the last activity can be missing.
 * - `failed` — nothing was written. The delete continued. A damaged signing key, an export that the key did not sign, or a folder that did not take the export, does not give it: the delete then refuses with 409 `conflict`.
 */
export type DeleteExportOutcome = "none" | "written" | "written_unflushed" | "failed";

/** The body of a `DELETE {A}` response. */
export type DeleteAnalysisResponse = {
    deleted: true;
    workspace: WorkspaceDisposalView;
    export: DeleteExportOutcome;
    /** The export of a delete with `folder=lost`, which has no workspace folder to hold it. */
    exportPath?: string;
};

/** The body of `POST /api/v1/analyses/resolve`. */
export type ResolveAnalysisRequest = {
    /** The absolute folder of the client. The anchor marker walk starts there. */
    cwd: string;
    /** An analysis by id or by name. It takes priority over `project` and `cwd`. */
    ref?: string;
    /** A project by id or by name: the candidates are its analyses. */
    project?: string;
    /** Reconcile each known anchor against `cwd` first, as a chat launch does. */
    recover?: boolean;
    /**
     * Record a sighting of the anchor folder that the resolve reaches (default `true`). A read command sends
     * `false`: a report is not a sighting, and an agent can run it unprompted.
     */
    touch?: boolean;
};

/** An analysis that shares the name of a reference, with the last known path of its anchor folder. */
export type AnalysisCandidate = AnalysisView & {
    /** `null` when the anchor row is gone. */
    anchorPath: string | null;
};

/**
 * What a folder or a reference resolves to. `describe` is the one-line context for a person.
 *
 * - `analysis` — one clear target. `others` holds the analyses that share the name of `ref`, newest first.
 * - `anchor` — a tracked folder with zero or more analyses, none of them a clear target.
 * - `pick` — candidates to pick from: the analyses of `project`, or the newest analyses when `ref` matched nothing.
 * - `copy` — the marker folder `dir` is a copy of the tracked folder `original`, which still holds the same marker. Give the copy a new identity first.
 * - `unverified` — the marker folder `dir` names the tracked folder `original`, which does not answer. It can be a copy or a move.
 * - `empty` — no tracked folder at or above `cwd`.
 *
 * A candidate list holds at most the `MAX_PER_PAGE` newest analyses.
 */
export type ResolvedContextView =
    | { kind: "analysis"; describe: string; analysis: AnalysisView; anchorPath: string; others: AnalysisCandidate[] }
    | { kind: "anchor"; describe: string; anchorPath: string; analyses: AnalysisView[] }
    | { kind: "pick"; describe: string; analyses: AnalysisView[] }
    | { kind: "copy"; describe: string; cwd: string; dir: string; original: string }
    | { kind: "unverified"; describe: string; cwd: string; dir: string; original: string }
    | { kind: "empty"; describe: string; cwd: string };

/** The body of a `POST {A}/output-dir` response: the workspace folder, which exists after the call. */
export type OutputDirView = {
    path: string;
};

/** The body of `POST /api/v1/analyses/link-probe`: the folder that will hold a new analysis, and the paths of its first sources. */
export type LinkProbeRequest = {
    /** The absolute path of the folder that becomes the anchor of the analysis. */
    folder: string;
    /** Absolute paths of the sources. */
    paths: string[];
};

/** The body of a link probe response. `copyWarning` is present when staging will copy a source, because the sources dir cannot link it, or it is on another device. */
export type LinkProbeResult = {
    copyWarning: string | null;
    /** The paths that `copyWarning` names. Empty when it is `null`. */
    copyPaths: string[];
};

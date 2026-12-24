import { statfs } from "node:fs/promises";
import { join, relative, sep } from "node:path";

import type { CompletedFile, CompletedPlace, DownloadFolder, ProjectDownloads } from "@inflexa-ai/harness";
import type { AgentSession } from "@inflexa-ai/harness/auth/types.js";
import type { GateFailure } from "@inflexa-ai/harness/lib/hooks.js";
import { randomUUIDv7 } from "bun";
import { err, ok, ResultAsync, type Result } from "neverthrow";

import { describeSourceRule } from "../../api/sources.ts";
import type { DbError } from "../../db/errors.ts";
import { addItems, grantStoredCopyAnswer, setDownloadDir, setStandingItem } from "../../db/primary_mutation.ts";
import { getAnalysis, getItemOverPath, getProjectDownloads, listUncopiedItemPaths, type HoldingItem } from "../../db/primary_query.ts";
import { mkdirResult } from "../../lib/fs.ts";
import { getLogger } from "../../lib/log.ts";
import { foldEntry } from "../../lib/source_entry.ts";
import type { ProjectDownloads as DownloadSettings, ProjectId } from "../../types/project.ts";
import type { SourceRule } from "../../types/source.ts";
import { resolveAnchor } from "../anchor/anchor.ts";
import { copyWarningOf, type CopyProbeOpts } from "../staging/link.ts";
import type { ArrivedFile, ArrivedOutcome, PassError } from "../staging/pass.ts";
import { checkSourcePath, readProtectedFolders } from "../staging/rules.ts";

// The two folders of a project (project-sources): the project folder, which is a standing item of its Local files, and
// the download folder, which receives the files of the tool `download`.

const DOWNLOAD_FOLDER_NAME = "downloads";

/** Why a project has no folder to use: a fault of the store, or a condition that the person can repair. */
export type FolderError = DbError | FolderUnusable;

/** `offDisk`: the project has a folder, and the disk does not show it now. Each other reason means that no download can write. */
type FolderUnusable = { type: "folder_unusable"; offDisk: boolean; message: string };

function unusable(message: string, offDisk = false): FolderError {
    return { type: "folder_unusable", offDisk, message };
}

/** The real path of a folder that the source rules pass, or the rule that refuses it. `null`: the path is a file. */
async function checkedFolder(path: string): Promise<Result<string | null, SourceRule>> {
    const checked = await checkSourcePath({ given: path, agentBase: null }, await readProtectedFolders());
    return checked.map(({ realPath, isFolder }) => (isFolder ? realPath : null));
}

/** The path of an anchor on the disk now, or `null` when it is not found. */
function anchorFolder(anchorId: string): ResultAsync<string | null, DbError> {
    return resolveAnchor(anchorId, { touch: false }).map((resolved) => resolved?.path ?? null);
}

/**
 * Make sure that the home folder of a project is the standing item of its Local files. A project with no home folder, a
 * folder that is not on the disk now, and a folder that a source rule refuses change nothing.
 */
export async function holdProjectFolder(projectId: string): Promise<Result<void, DbError>> {
    const settings = getProjectDownloads(projectId);
    if (settings.isErr()) return err(settings.error);
    if (settings.value === null || settings.value.homeAnchorId === null) return ok(undefined);
    const home = await anchorFolder(settings.value.homeAnchorId);
    if (home.isErr()) return err(home.error);
    if (home.value === null) return ok(undefined);
    const folder = await checkedFolder(home.value);
    if (folder.isErr()) {
        getLogger("sources").info({ projectId, rule: folder.error }, "the project folder is not an item of the Local files, because a source rule refuses it");
        return ok(undefined);
    }
    if (folder.value === null) return ok(undefined);
    return setStandingItem(projectId, { id: randomUUIDv7(), path: folder.value, isDir: true }, randomUUIDv7()).map(() => undefined);
}

/** The download folder of a project: its path, and whether a person set it. */
export type ProjectDownloadFolder = { readonly path: string; readonly set: boolean };

const SET_COMMAND = "`inflexa project downloads set <folder>`";

/**
 * The download folder of a project: the folder that a person set, else `downloads` in the project folder, else `downloads`
 * in the folder of the anchor `analysisAnchorId` for a project with no home folder. It makes no folder.
 */
export async function downloadFolderOf(settings: DownloadSettings, analysisAnchorId: string | null): Promise<Result<ProjectDownloadFolder, FolderError>> {
    if (settings.downloadDir !== null) return ok({ path: settings.downloadDir, set: true });
    const anchorId = settings.homeAnchorId ?? analysisAnchorId;
    if (anchorId === null) return err(unusable(`The project has no folder. Set a download folder with ${SET_COMMAND}.`));
    const base = await anchorFolder(anchorId);
    if (base.isErr()) return err(base.error);
    if (base.value === null) return err(unusable(`The project folder is not on the disk now. Set a download folder with ${SET_COMMAND}.`, true));
    const folder = await checkedFolder(base.value);
    if (folder.isErr()) {
        return err(unusable(`${base.value}: ${describeSourceRule(folder.error)} Set a download folder with ${SET_COMMAND}.`, folder.error === "unresolved"));
    }
    return ok({ path: join(folder.value ?? base.value, DOWNLOAD_FOLDER_NAME), set: false });
}

/** A changed download folder: its real path, and the source that got it as a new item, or `null` when an item held it already. */
export type ChangedDownloadFolder = { readonly path: string; readonly addedTo: string | null };

/**
 * Set the download folder of a project to an existing folder that the source rules pass, and make it an item of the
 * project when no item holds it. A sandbox mounts the sources that the project has at its start, thus a source that comes
 * with the first download would be absent in the sandbox of the step that downloads. `null`: the project is gone.
 */
export async function changeDownloadFolder(
    projectId: ProjectId,
    given: string,
): Promise<Result<ChangedDownloadFolder | null, DbError | { type: "refused"; rule: SourceRule | "not_a_folder" }>> {
    const folder = await checkedFolder(given);
    if (folder.isErr()) return err({ type: "refused", rule: folder.error });
    const path = folder.value;
    if (path === null) return err({ type: "refused", rule: "not_a_folder" });
    const changed = setDownloadDir(projectId, path);
    if (changed.isErr()) return err(changed.error);
    const settings = getProjectDownloads(projectId);
    if (settings.isErr()) return err(settings.error);
    if (settings.value === null) return ok(null);
    const holding = await itemOfDownloads(projectId, path);
    if (holding.isOk()) return ok({ path, addedTo: holding.value.added ? holding.value.item.sourceId : null });
    return holding.error.type === "no_item" ? ok({ path, addedTo: null }) : err(holding.error);
}

/**
 * The copy warning of the project folder and of a download folder that a person set, or `null`: the person answered, each
 * folder links, or its item has the consent of its add.
 */
export async function copyQuestionOf(projectId: string, probe: CopyProbeOpts): Promise<Result<string | null, DbError>> {
    const settings = getProjectDownloads(projectId);
    if (settings.isErr()) return err(settings.error);
    if (settings.value === null || settings.value.copyAnswer !== null) return ok(null);
    const paths: string[] = [];
    const home = settings.value.homeAnchorId === null ? null : await anchorFolder(settings.value.homeAnchorId).unwrapOr(null);
    for (const given of [home, settings.value.downloadDir]) {
        const folder = given === null ? null : (await checkedFolder(given)).unwrapOr(null);
        if (folder === null) continue;
        const holding = getItemOverPath(projectId, folder);
        if (holding.isErr()) return err(holding.error);
        if (holding.value?.copyAllowed !== true) paths.push(holding.value?.path ?? folder);
    }
    const distinct = [...new Set(paths)];
    const uncopied = listUncopiedItemPaths(projectId, distinct);
    if (uncopied.isErr()) return err(uncopied.error);
    return ok((await copyWarningOf(distinct, probe, uncopied.value))?.text ?? null);
}

/** The work of the sources that the port starts: the stage of arrived files, and a pass of a source. */
export type SourceStage = {
    readonly arrive: (sourceId: string, item: HoldingItem, files: readonly ArrivedFile[]) => Promise<Result<ArrivedOutcome[], PassError>>;
    readonly queuePass: (sourceId: string) => void;
};

function gateFailure(reason: string): GateFailure {
    return { reason, suspend: false };
}

function storeFailure(cause: DbError): GateFailure {
    getLogger("sources").warn({ err: cause }, "the download folder of a project was not read");
    return gateFailure("the store of the project cannot be read now");
}

function folderFailure(e: FolderError): GateFailure {
    return e.type === "folder_unusable" ? gateFailure(e.message) : storeFailure(e);
}

/** The project of the analysis of a session. */
function projectOfSession(session: AgentSession): Result<{ projectId: ProjectId; anchorId: string | null; settings: DownloadSettings }, GateFailure> {
    if (session.scope.kind !== "analysis") return err(gateFailure("a download needs an analysis"));
    const analysis = getAnalysis(session.scope.analysisId);
    if (analysis.isErr()) return err(storeFailure(analysis.error));
    if (analysis.value === null) return err(gateFailure("the analysis does not exist any more"));
    const { projectId, anchorId } = analysis.value;
    const settings = getProjectDownloads(projectId);
    if (settings.isErr()) return err(storeFailure(settings.error));
    if (settings.value === null) return err(gateFailure("the project does not exist any more"));
    return ok({ projectId, anchorId, settings: settings.value });
}

/** The free space of a disk that a download leaves to the person and to the work of the analyses. */
const DISK_RESERVE_BYTES = 1024 ** 3;

/** The download folder of the project of a session. The call makes the default one. */
async function openDownloadFolder(session: AgentSession): Promise<Result<DownloadFolder, GateFailure>> {
    const project = projectOfSession(session);
    if (project.isErr()) return err(project.error);
    const folder = await downloadFolderOf(project.value.settings, project.value.anchorId);
    if (folder.isErr()) return err(folderFailure(folder.error));
    const { path, set } = folder.value;
    if (!set) {
        const made = mkdirResult(path, "make the download folder");
        if (made.isErr()) return err(gateFailure(`the download folder ${path} could not be made`));
    }
    const checked = await checkedFolder(path);
    if (checked.isErr()) return err(gateFailure(`${path}: ${describeSourceRule(checked.error)} The user can set a download folder with ${SET_COMMAND}`));
    // A link in the place of the default folder can lead to a folder that the person did not give to the project. A real
    // path that differs only in its case is the same folder on a disk with no regard to case.
    if (checked.value === null || foldEntry(checked.value) !== foldEntry(path)) {
        return err(gateFailure(`${path} is not a folder, or it is a link. The user can set a download folder with ${SET_COMMAND}`));
    }
    // A disk that does not tell its free space gives no limit: a full disk then fails the write.
    const disk = await statfs(checked.value).catch(() => null);
    return ok({ hostPath: checked.value, maxCallBytes: disk === null ? undefined : Math.max(0, disk.bavail * disk.bsize - DISK_RESERVE_BYTES) });
}

/** The live item that holds the download folder. A folder below no item becomes an item, as an add of the person who set it. */
async function itemOfDownloads(projectId: ProjectId, path: string): Promise<Result<{ item: HoldingItem; added: boolean }, DbError | { type: "no_item" }>> {
    const held = await holdProjectFolder(projectId);
    if (held.isErr()) return err(held.error);
    const present = getItemOverPath(projectId, path);
    if (present.isErr()) return err(present.error);
    if (present.value?.copyAllowed === true) return ok({ item: present.value, added: false });
    const added = present.value === null;
    if (added) {
        const outcome = addItems(projectId, [{ id: randomUUIDv7(), path, isDir: true }], randomUUIDv7(), new Set());
        if (outcome.isErr()) return err(outcome.error);
    }
    const granted = grantStoredCopyAnswer(projectId, path);
    if (granted.isErr()) return err(granted.error);
    return getItemOverPath(projectId, path).andThen((item) => (item === null ? err({ type: "no_item" as const }) : ok({ item, added })));
}

function placeOf(sourceId: string, outcome: ArrivedOutcome): CompletedPlace {
    return outcome.kind === "staged" ? { kind: "placed", indexRootId: sourceId, path: outcome.rel, version: outcome.version } : outcome;
}

async function publishDownloads(
    session: AgentSession,
    { hostPath: path }: DownloadFolder,
    files: readonly CompletedFile[],
    stage: SourceStage,
): Promise<Result<CompletedPlace[], GateFailure>> {
    const project = projectOfSession(session);
    if (project.isErr()) return err(project.error);
    const { projectId } = project.value;
    const holding = await itemOfDownloads(projectId, path);
    if (holding.isErr()) {
        return err(holding.error.type === "no_item" ? gateFailure("the download folder is not a folder of the project") : storeFailure(holding.error));
    }
    const { item, added } = holding.value;
    const prefix = relative(item.path, path).split(sep).filter(Boolean);
    const arrived = files.map((file): ArrivedFile => ({ below: [...prefix, file.path].join("/"), sizeBytes: file.sizeBytes, sha256: file.sha256 }));
    const outcomes = await stage.arrive(item.sourceId, item, arrived);
    // The folder can hold files from before it was an item.
    if (added) stage.queuePass(item.sourceId);
    if (outcomes.isErr()) {
        getLogger("sources").warn({ err: outcomes.error, sourceId: item.sourceId }, "the files of a download were not staged");
        return err(gateFailure("the files are in the download folder, but the project cannot show them now"));
    }
    return ok(outcomes.value.map((outcome) => placeOf(item.sourceId, outcome)));
}

/** The download port of the harness over the folders of the projects. */
export function projectDownloadsPort(stage: SourceStage): ProjectDownloads {
    return {
        folderOf: (session) => new ResultAsync(openDownloadFolder(session)),
        filesComplete: (session, folder, files) => new ResultAsync(publishDownloads(session, folder, files, stage)),
    };
}

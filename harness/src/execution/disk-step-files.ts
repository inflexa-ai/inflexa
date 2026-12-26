/**
 * The two answers of the `ArtifactRegistry` about the files of a step, for a host that keeps each file on a disk.
 */

import type { Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

import { ResultAsync } from "neverthrow";

import type { AgentSession } from "../auth/types.js";
import { allWithConcurrency } from "../lib/async-utils.js";
import { createNoopLogger } from "../lib/console-logger.js";
import { errnoOf } from "../lib/fs-result.js";
import type { GateFailure } from "../lib/hooks.js";
import { IGNORED_DIRS } from "../sandbox/ignored-dirs.js";
import { diskVersionOf, openBelow } from "../workspace/confined-open.js";
import { hostDirectoryOf, type DiskRootsDeps } from "../workspace/disk-roots.js";
import type { ReadRoot } from "../workspace/host-files.js";
import { runStepDir } from "../workspace/paths.js";
import { below, parseReadPath } from "../workspace/read-access.js";
import type { ArtifactRegistry, StepResult, StepResults, VersionRead } from "./artifact-registry.js";

/** The clock of a drive can differ from the one of the analysis trees, and some file systems give whole seconds. */
const CLOCK_MARGIN_MS = 2_000;

const OPEN_WIDTH = 8;

const ABSENT: VersionRead = { kind: "absent" };
const UNKNOWN: VersionRead = { kind: "unknown" };

/** The tree of a canonical path and the path below it, or `undefined` for a path that names no file of one. */
function placeOf(path: string, ownId: string): { readonly root: ReadRoot; readonly relative: string } | undefined {
    const parsed = parseReadPath(path);
    if (parsed.kind !== "index_root" && parsed.kind !== "tree") return undefined;
    const relative = below(parsed.rest);
    if (relative === undefined) return undefined;
    if (parsed.kind === "index_root") return { root: { kind: "index_root", indexRootId: parsed.indexRootId }, relative };
    return { root: parsed.id === ownId ? { kind: "own" } : { kind: "sibling", analysisId: parsed.id }, relative };
}

/** No writer can set the change time, thus a file that has an earlier one is the file that the step read. */
async function versionAt(directory: string, relative: string, startedAtFsMs: number): Promise<VersionRead> {
    const opened = await openBelow(directory, relative, "file", ({ handle }) => handle.stat({ bigint: true }));
    if (opened.isErr() || opened.value.kind === "out_of_scope") return UNKNOWN;
    if (opened.value.kind === "not_found") return ABSENT;
    const stats = opened.value.value;
    const now = { version: diskVersionOf(stats), size: Number(stats.size) };
    return Number(stats.ctimeMs) + CLOCK_MARGIN_MS < startedAtFsMs ? { kind: "version", ...now } : { kind: "unknown", now };
}

/** The regular files below the folder of a step. A folder or a file that cannot be read costs only itself. */
async function resultsBelow(stepDir: string, stepPath: string): Promise<StepResults> {
    const files: StepResult[] = [];
    const notStored: { readonly path: string; readonly error: string }[] = [];
    async function walk(folder: string): Promise<void> {
        let entries: Dirent[];
        try {
            entries = await readdir(join(stepDir, folder), { withFileTypes: true });
        } catch (cause) {
            if (errnoOf(cause) === "ENOENT") return;
            if (folder === "") throw cause;
            notStored.push({ path: `${stepPath}/${folder}`, error: "The folder cannot be read." });
            return;
        }
        for (const entry of entries) {
            const path = folder === "" ? entry.name : `${folder}/${entry.name}`;
            if (entry.isDirectory()) {
                if (!IGNORED_DIRS.has(entry.name)) await walk(path);
            } else if (entry.isFile()) {
                try {
                    const stats = await lstat(join(stepDir, path));
                    if (stats.isFile()) files.push({ path, size: stats.size });
                } catch (cause) {
                    if (errnoOf(cause) !== "ENOENT") notStored.push({ path: `${stepPath}/${path}`, error: "The file cannot be read." });
                }
            }
        }
    }
    await walk("");
    return { files, notStored };
}

/** The answers for a host whose `HostFiles` is `createWorkspaceDiskFiles` over the same `deps`. */
export function createDiskStepFiles(deps: DiskRootsDeps): Pick<ArtifactRegistry, "resultsOf" | "versionsRead"> {
    const logger = (deps.logger ?? createNoopLogger()).named("disk-step-files");

    async function versionsOf(ownId: string, startedAtFsMs: number, paths: readonly string[], session: AgentSession): Promise<readonly VersionRead[]> {
        const directories = new Map<string, Promise<string | undefined>>();
        const directoryOf = (root: ReadRoot): Promise<string | undefined> => {
            const key = JSON.stringify(root);
            const known = directories.get(key);
            if (known !== undefined) return known;
            const directory = hostDirectoryOf(deps, session, root).catch((cause: unknown) => {
                logger.warn("the versions of the files of a root are not known", { root, ...logger.errorFields(cause) });
                return undefined;
            });
            directories.set(key, directory);
            return directory;
        };
        return allWithConcurrency(
            paths.map((path) => async (): Promise<VersionRead> => {
                const place = placeOf(path, ownId);
                if (place === undefined) return ABSENT;
                const directory = await directoryOf(place.root);
                return directory === undefined ? UNKNOWN : versionAt(directory, place.relative, startedAtFsMs);
            }),
            OPEN_WIDTH,
        );
    }

    return {
        resultsOf: ({ resourceId, runId, stepId }) => {
            const stepPath = runStepDir(runId, stepId);
            return ResultAsync.fromPromise(
                deps.resolveWorkspaceRoot(resourceId).then((root) => resultsBelow(join(root, stepPath), stepPath)),
                (cause): GateFailure => {
                    logger.error("the folder of the step cannot be read", { runId, stepId, ...logger.errorFields(cause) });
                    return { reason: "the folder of the step cannot be read", suspend: false };
                },
            );
        },
        versionsRead: ({ resourceId, startedAtFsMs }, paths, session) => ResultAsync.fromSafePromise(versionsOf(resourceId, startedAtFsMs, paths, session)),
    };
}

/**
 * The name of a file in a provenance log: the analysis that made it, its path, and its version. One file has one name for its
 * maker and for each reader, before and after it moves to the storage of the host. Each file of an entry gets its name here.
 */

import { posix } from "node:path";

import type { ProvFileIdentity, ProvFileVersion, ProvReadFacts } from "@inflexa-ai/prov-kernel";
import { z } from "zod";

import type { DownloadSource } from "../downloads/source.js";
import { CONVERSATION_SESSIONS_ROOT } from "../lib/session-dirs.js";
import { isUuid } from "../lib/uuid.js";
import { PATH_MAX_BYTES } from "../state/file-rows.js";
import { isPrivate, isSafeId, REPORT_SESSIONS_ROOT, RUNS_ROOT } from "../workspace/paths.js";
import type { PlacedAnalysis } from "../workspace/project-view.js";
import { parseReadPath } from "../workspace/read-access.js";

/** The form of each hash of the harness. Uppercase hex is not one, because two spellings of one hash are two names. */
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the published form of a hash in the kernel, and `z.hash` also takes uppercase hex.
export const Sha256Schema = z.templateLiteral(["sha256:", z.string().regex(/^[0-9a-f]{64}$/)]);
export type Sha256 = z.infer<typeof Sha256Schema>;

export type NamedFile = { readonly path: string; readonly hash?: string; readonly identity: ProvFileIdentity };
export type WrittenFile = NamedFile & { readonly hash: Sha256; readonly size: number };
export type DownloadedFile = NamedFile & { readonly size: number; readonly source: DownloadSource };
export type FileRead = NamedFile & { readonly read: ProvReadFacts; readonly download?: DownloadSource };

/** A path in the tree of an analysis, or the canonical `/project/...` path of a file of the project. `isRecord`: it is in the records of the harness. */
export type FilePlace = { readonly analysisId?: string; readonly path: string; readonly isRecord?: boolean };

/** The run that made a file, from its path in the tree of its analysis. */
function runOf(path: string): string | undefined {
    const [root, runId, file] = path.split("/", 3);
    return root === RUNS_ROOT && runId !== undefined && isUuid(runId) && file !== undefined ? runId : undefined;
}

/** Whether a path with these first segments is in a folder of the harness. `reports/` is a usual name for a folder of a person. */
function isHarnessStart(root?: string, id?: string, file?: string): boolean {
    if (id === undefined || file === undefined) return false;
    return root === RUNS_ROOT ? isUuid(id) : (root === REPORT_SESSIONS_ROOT || root === CONVERSATION_SESSIONS_ROOT) && isSafeId(id);
}

function isOfHarness(path: string): boolean {
    return isHarnessStart(...path.split("/", 3));
}

/**
 * Each folder of an index root that can be the output folder of an analysis with the file at `path`, a path below the index root. No view names a folder with a longer path than an item can have. Thus a path of many thousand folders, which a
 * program in the sandbox can report, gives only some.
 */
export function possibleOutputFolders(path: string): string[] {
    const segments = path.split("/");
    const folders: string[] = [];
    let length = -1;
    for (let count = 0; count < segments.length && length <= PATH_MAX_BYTES; count++) {
        if (isHarnessStart(segments[count], segments[count + 1], segments[count + 2])) folders.push(path.slice(0, Math.max(length, 0)));
        length += (segments[count] ?? "").length + 1;
    }
    return folders;
}

/**
 * Gives the place of each path that a session of `analysisId` read. A relative path starts at the root of the analysis. `null` for a
 * path in no analysis and in no source folder, for example `/usr/lib/x.py`: the id of an analysis in a log is a UUID.
 * `analyses` must name each analysis whose output folder holds the path, also the own one: the siblings of a view have a limit.
 */
export function placesOf(analysisId: string, analyses: readonly PlacedAnalysis[]): (path: string) => FilePlace | null {
    const makerOf = makersOf(analyses);
    return (path) => {
        const canonical = posix.resolve("/", analysisId, path);
        const parsed = parseReadPath(canonical);
        switch (parsed.kind) {
            case "tree":
                return isUuid(parsed.id) && parsed.rest !== ""
                    ? { analysisId: parsed.id, path: parsed.rest, isRecord: isPrivate(parsed.rest) || undefined }
                    : null;
            case "index_root": {
                if (parsed.rest === "") return null;
                const made = makerOf(parsed.indexRootId, parsed.rest);
                if (made !== undefined && isOfHarness(made.path)) return made;
                return { path: canonical, isRecord: isPrivate(parsed.rest) || (made !== undefined && isPrivate(made.path)) || undefined };
            }
            case "relative":
            case "project_root":
            case "refused":
                return null;
            default: {
                const exhaustive: never = parsed;
                return exhaustive;
            }
        }
    };
}

/**
 * Gives the analysis whose output folder holds a file of an index root, and the path of the file below the folder. The inner one of
 * two folders wins, and two analyses with one folder give none.
 */
function makersOf(
    analyses: readonly PlacedAnalysis[],
): (indexRootId: string, path: string) => { readonly analysisId: string; readonly path: string } | undefined {
    const byRoot = new Map<string, Map<string, string | null>>();
    for (const { analysisId, output } of analyses) {
        if (output === null) continue;
        const folders = byRoot.get(output.indexRootId) ?? new Map<string, string | null>();
        folders.set(output.folder, folders.has(output.folder) ? null : analysisId);
        byRoot.set(output.indexRootId, folders);
    }
    // A look at each length and not at each folder: a project can have thousands of analyses, and a step can read many thousand files.
    const lengths = new Map([...byRoot].map(([id, folders]) => [id, [...new Set([...folders.keys()].map(({ length }) => length))].sort((a, b) => b - a)]));
    return (indexRootId, path) => {
        for (const length of lengths.get(indexRootId) ?? []) {
            if (length > 0 && path.charAt(length) !== "/") continue;
            const analysisId = byRoot.get(indexRootId)?.get(path.slice(0, length));
            if (analysisId === undefined) continue;
            return analysisId === null ? undefined : { analysisId, path: path.slice(length === 0 ? 0 : length + 1) };
        }
        return undefined;
    };
}

/** The harness knows the bytes of a file with no version and of one with its own hash, thus the run in the path made them. */
function isMade({ version }: ProvFileIdentity): boolean {
    return version === undefined || version.startsWith("sha256:");
}

function named({ analysisId, path }: FilePlace, version: ProvFileVersion | undefined, hash?: Sha256): NamedFile {
    return { path, hash, identity: { analysisId, runId: isMade({ version }) ? runOf(path) : undefined, version } };
}

/** What a reader received. `version` is the opaque text of the host, and `null` when the host gave none. No other value changes a name. */
export type Received = {
    readonly version: string | null;
    readonly download?: DownloadSource;
};

/**
 * What the harness knows of the bytes of a file. The knowledge decides the name, and a name is permanent. Thus each value that
 * changes a name is necessary, and each absent fact has a value of its own. A name with no version says that the bytes are the
 * last ones of a step that ended, thus each kind that can give one holds the evidence.
 */
export type Bytes = MadeBytes | OwnReadBytes | DownloadedBytes | ReadBytes;

/** `isLast`: the path has these bytes at the end of the step or the call. A path that is gone has none, thus no write to it is the last one. */
type OwnBytes = { readonly hash: Sha256; readonly isLast: boolean };
type MadeBytes = OwnBytes & { readonly kind: "written"; readonly size: number };
/** A read of a file that the own step of the reader wrote. */
type OwnReadBytes = OwnBytes & { readonly kind: "own"; readonly received: Received };
type DownloadedBytes = { readonly kind: "downloaded"; readonly version: string; readonly size: number; readonly source: DownloadSource };
/** The written item that speaks for a file: its own one, or the one of the folder dataset that has it as a member. */
type ItemOfFile = {
    /** The path of the item. */
    readonly item: string;
    readonly hash: string | null;
    readonly sizeBytes: number | null;
};
type ReadBytes =
    /** A read of a file that another step, another call, or a person left. */
    | {
          readonly kind: "read";
          /** The written item that speaks for the bytes of the read. `null`: the place has none, or its step can write the file again. */
          readonly item: ItemOfFile | null;
          /** `null` when the host gave no size. */
          readonly size: number | null;
          readonly received: Received;
          readonly reader: string;
      }
    /**
     * A read that nobody can identify. `reader` is its place: the run and the step, or the key of the call. A command gives the
     * key of its call for a file of its own step, because the step writes the file again between two commands.
     */
    | { readonly kind: "unidentified"; readonly reason: string; readonly received: Received; readonly reader: string };

/** The name of a file, from its place and from what the harness knows of its bytes. */
export function fileOf(place: FilePlace & { readonly analysisId: string }, bytes: MadeBytes): WrittenFile;
export function fileOf(place: FilePlace & { readonly analysisId: string }, bytes: OwnReadBytes): FileRead;
export function fileOf(place: FilePlace, bytes: DownloadedBytes): DownloadedFile;
export function fileOf(place: FilePlace, bytes: ReadBytes): FileRead;
export function fileOf(place: FilePlace, bytes: Bytes): WrittenFile | DownloadedFile | FileRead {
    switch (bytes.kind) {
        case "written":
            return { ...ownFile(place, bytes.hash, bytes.isLast), hash: bytes.hash, size: bytes.size };
        case "own":
            return { ...ownFile(place, bytes.hash, bytes.isLast), ...factsOf(bytes.received) };
        case "downloaded":
            return { ...named(place, `version:${bytes.version}`), size: bytes.size, source: bytes.source };
        case "unidentified":
            return { ...named(place, `unknown:${bytes.reader}`), ...factsOf(bytes.received, bytes.reason) };
        case "read": {
            const { item, size, received, reader } = bytes;
            // The item of a dataset has the size of its folder, thus a member has nothing to compare.
            const isMember = item !== null && item.item !== place.path;
            const isReplaced = item !== null && !isMember && size !== null && item.sizeBytes !== null && size !== item.sizeBytes;
            const hash = isMember ? undefined : Sha256Schema.safeParse(item?.hash).data;
            const isNamed = item !== null && !isReplaced && (hash !== undefined || runOf(place.path) !== undefined);
            if (isNamed) return { ...ownFile(place, hash, true), ...factsOf(received) };
            if (received.version === null) return fileOf(place, { kind: "unidentified", reason: "no-version", received, reader });
            return { ...named(place, `version:${received.version}`), ...factsOf(received) };
        }
        default: {
            const exhaustive: never = bytes;
            return exhaustive;
        }
    }
}

/** A step that ended never writes again, thus the path of a run is one file: the last bytes of its step. */
function ownFile(place: FilePlace, hash: Sha256 | undefined, isLast: boolean): NamedFile {
    return named(place, isLast && runOf(place.path) !== undefined ? undefined : hash, hash);
}

function factsOf({ version, download }: Received, unidentified?: string): Pick<FileRead, "read" | "download"> {
    return { read: { version: version === null ? undefined : `version:${version}`, unidentified }, download };
}

/** What a file is to its reader. Its name decides it, thus one file never has two sources in a document. */
export function sourceOf({ path, identity }: NamedFile): "project" | "artifact" | "input" {
    if (identity.analysisId === undefined) return "project";
    return isOfHarness(path) || isMade(identity) ? "artifact" : "input";
}

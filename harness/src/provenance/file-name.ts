/**
 * The name of a file in a provenance log: the analysis that made it, its path, and its version. One file has one name for its
 * maker and for each reader, before and after it moves to the storage of the host. Each file of an entry gets its name here.
 */

import { posix } from "node:path";

import type { ProvFileIdentity, ProvFileVersion, ProvReadFacts, ProvReadRanges } from "@inflexa-ai/prov-kernel";
import { z } from "zod";

import type { DownloadSource } from "../downloads/source.js";
import { CONVERSATION_SESSIONS_ROOT } from "../lib/session-dirs.js";
import { isSafeId, REPORT_SESSIONS_ROOT, RUNS_ROOT } from "../workspace/paths.js";
import type { ProjectView } from "../workspace/project-view.js";
import { parseReadPath } from "../workspace/read-access.js";

/** The form of each hash of the harness. Uppercase hex is not one, because two spellings of one hash are two names. */
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the published form of a hash in the kernel, and `z.hash` also takes uppercase hex.
const Sha256Schema = z.templateLiteral(["sha256:", z.string().regex(/^[0-9a-f]{64}$/)]);
type Sha256 = z.infer<typeof Sha256Schema>;

export type NamedFile = { readonly path: string; readonly hash?: string; readonly identity: ProvFileIdentity };
export type WrittenFile = NamedFile & { readonly hash: Sha256; readonly size: number };
export type DownloadedFile = NamedFile & { readonly size: number; readonly source: DownloadSource };
export type FileRead = NamedFile & { readonly read: ProvReadFacts; readonly download?: DownloadSource };

/** A path in the tree of an analysis, or the canonical `/project/...` path of a file of the project. */
export type FilePlace = { readonly analysisId?: string; readonly path: string };

export function isUuid(id: string): boolean {
    return z.guid().safeParse(id).success;
}

/** The run that made a file, from its path in the tree of its analysis. */
function runOf(path: string): string | undefined {
    const [root, runId, ...rest] = path.split("/");
    return root === RUNS_ROOT && runId !== undefined && isUuid(runId) && rest.length > 0 ? runId : undefined;
}

/** Whether a path is in a folder of the harness. `reports/` is a usual name for a folder of a person. */
function isOfHarness(path: string): boolean {
    const [root, session, ...rest] = path.split("/");
    const isOfSession = (root === REPORT_SESSIONS_ROOT || root === CONVERSATION_SESSIONS_ROOT) && session !== undefined && isSafeId(session) && rest.length > 0;
    return isOfSession || runOf(path) !== undefined;
}

/**
 * The place of a path that a session of `analysisId` read. A relative path starts at the root of the analysis. `null` for a
 * path in no analysis and in no source folder, for example `/usr/lib/x.py`: the id of an analysis in a log is a UUID. The
 * view must name each analysis whose output folder holds the path, because the list of the siblings has a limit.
 */
export function placeOf(path: string, analysisId: string, view: Pick<ProjectView, "output" | "siblings">): FilePlace | null {
    const canonical = posix.resolve("/", analysisId, path);
    const parsed = parseReadPath(canonical);
    switch (parsed.kind) {
        case "tree":
            return isUuid(parsed.id) && parsed.rest !== "" ? { analysisId: parsed.id, path: parsed.rest } : null;
        case "index_root":
            if (parsed.rest === "") return null;
            return makerOf(parsed.indexRootId, parsed.rest, [{ analysisId, output: view.output }, ...view.siblings]) ?? { path: canonical };
        case "relative":
        case "project_root":
        case "refused":
            return null;
        default: {
            const exhaustive: never = parsed;
            return exhaustive;
        }
    }
}

/** The analysis whose output folder holds a file of an index root. The inner one of two folders wins, and two analyses with one folder give none. */
function makerOf(
    indexRootId: string,
    path: string,
    analyses: readonly Pick<ProjectView["siblings"][number], "analysisId" | "output">[],
): FilePlace | undefined {
    const holders = analyses.flatMap(({ analysisId, output }) => {
        if (output === null || output.indexRootId !== indexRootId) return [];
        const folder = output.folder === "" ? "" : `${output.folder}/`;
        return path.startsWith(folder) ? [{ analysisId, folder }] : [];
    });
    const longest = Math.max(...holders.map(({ folder }) => folder.length));
    const [holder, other] = holders.filter(({ folder }) => folder.length === longest);
    if (holder === undefined || other !== undefined) return undefined;
    const own = path.slice(longest);
    return isOfHarness(own) ? { analysisId: holder.analysisId, path: own } : undefined;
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
    readonly ranges?: ProvReadRanges;
    readonly digest?: string;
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
/** The written item that speaks for a file: its own one, or the one of the folder dataset that holds it. */
type ItemOfFile = {
    readonly path: string;
    /** The path of the item. */
    readonly item: string;
    readonly hash: string | null;
    readonly sizeBytes: number;
};
type ReadBytes =
    /** A read of a file that another step, another call, or a person left. */
    | {
          readonly kind: "read";
          /**
           * The written item of the place, from before the read. `none`: the place has no item, and it is in no step, or its step ended
           * before the read. `not-ended`: nobody can show that the step ended, thus it can write the file again.
           */
          readonly item: ItemOfFile | "none" | "not-ended";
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
            const written = typeof item === "string" ? undefined : item;
            const isMember = written !== undefined && written.path !== written.item;
            const isReplaced = written !== undefined && !isMember && size !== null && size !== written.sizeBytes;
            const hash = isMember ? undefined : Sha256Schema.safeParse(written?.hash).data;
            const isLast = item !== "not-ended" && !isReplaced;
            if (isLast && (hash !== undefined || runOf(place.path) !== undefined)) return { ...ownFile(place, hash, isLast), ...factsOf(received) };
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

function factsOf({ version, ranges, digest, download }: Received, unidentified?: string): Pick<FileRead, "read" | "download"> {
    return { read: { version: version === null ? undefined : `version:${version}`, ranges, digest, unidentified }, download };
}

/** What a file is to its reader. Its name decides it, thus one file never has two sources in a document. */
export function sourceOf({ path, identity }: NamedFile): "project" | "artifact" | "input" {
    if (identity.analysisId === undefined) return "project";
    return isOfHarness(path) || isMade(identity) ? "artifact" : "input";
}

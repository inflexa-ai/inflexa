/** The names of the files that a reader opened outside its own folder: the place of each path, the questions to the host and to the tables, and the name. */

import { posix } from "node:path";

import type { ProvReadRanges } from "@inflexa-ai/prov-kernel";
import { ResultAsync } from "neverthrow";

import type { AgentSession } from "../auth/types.js";
import { within } from "../lib/async-utils.js";
import type { Logger } from "../lib/logger.js";
import { type FilePlace, fileOf, type FileRead, placesOf, possibleOutputFolders } from "../provenance/file-name.js";
import type { Querier } from "../state/db.js";
import { type DownloadedFile, type ProjectFile, readDownloadSources } from "../state/downloads.js";
import { queryListedFilePaths } from "../state/listed-files.js";
import { queryReadEvidence, type EvidenceReader, type ReadEvidence } from "../state/read-evidence.js";
import { RUNS_ROOT } from "../workspace/paths.js";
import type { OutputFolder, ProjectView } from "../workspace/project-view.js";
import { parseReadPath, PROJECT_ROOT, type ReadAccess } from "../workspace/read-access.js";
import type { VersionRead } from "./artifact-registry.js";

const QUESTION_LIMIT_MS = 30_000;
/** A program in the sandbox can report paths in any number of folders, and each page of them is a request to the host. */
const FOLDER_LIMIT = 1_000;
/** The ranges of a read are one text of an entry, and an entry holds 1 MiB. */
export const SPAN_LIMIT = 10_000;

/** What somebody says about one path that a reader opened. */
export type Answer =
    | { readonly kind: "version"; readonly version: string; readonly size: number | null }
    | Exclude<VersionRead, { kind: "version" }>
    | { readonly kind: "unidentified"; readonly reason: string };
/** The machine of a step has the view of its start. A read tool got its version from the host, with its own view. */
export type By = "machine" | "tool";
/** What one part of the record of a host says of the received bytes. With no value, it does not say the parts. */
export type Part = { readonly ranges?: ProvReadRanges; readonly digest?: string };

/** A read whose reader had each byte of the file. `digest` is the SHA-256 of them. */
export type WholeRead = { readonly path: string; readonly version: string; readonly digest: string };

/** Where a path leads. Each path has one, from before the first decision, and `key` is the only key of a lookup of its file. */
export type Place = {
    readonly file: FilePlace;
    readonly key: string;
    /** `folder-unknown`: the file can be in the output folder of an analysis that nobody could name, thus `file` can be wrong. */
    readonly kind: "own" | "of-a-step" | "of-an-analysis" | "of-the-project" | "folder-unknown";
    /** Whether the view of the start of a step holds the path. Only a read of its machine needs it. */
    readonly isInView: boolean;
    /** The file of an index root that the path names. */
    readonly projectFile: ProjectFile | undefined;
};

/** What the tables and the other readers say about the file of a place. `undefined`: a table that can say it gave no answer. */
export type Evidence = {
    readonly hasFile: boolean | undefined;
    readonly output: ReadEvidence["output"] | undefined;
    readonly download: DownloadedFile | null | undefined;
    /** The digest of the whole file at a version, when a read of the reader proved it. Two contents at one version prove nothing. */
    readonly digestAt: (version: string) => string | undefined;
};

/** Whether the kernel can sign the text. An unpaired surrogate has no bytes in UTF-8. */
export const isWellFormed = (text: string): boolean => Buffer.from(text).toString() === text;
export const unidentified = (reason: string): Answer => ({ kind: "unidentified", reason });
export const keyOf = (...parts: readonly (string | undefined)[]): string => JSON.stringify(parts);
const folderKey = ({ indexRootId, folder }: OutputFolder): string => keyOf(indexRootId, folder);
const placeKey = ({ analysisId, path }: FilePlace): string => keyOf(analysisId, path);

/** The canonical path of a file of an index root. The name of a file can start or end with a blank, thus each character of it stays. */
export const pathOf = ({ indexRootId, path }: ProjectFile): string => posix.join(PROJECT_ROOT, indexRootId, path);

/** The file of an index root that a canonical path names. */
export function projectFileOf(path: string): ProjectFile | undefined {
    const parsed = parseReadPath(path);
    return parsed.kind === "index_root" ? { indexRootId: parsed.indexRootId, path: parsed.rest } : undefined;
}

export type ReadNamesDeps = {
    readonly readAccess: Pick<ReadAccess, "outputsIn">;
    readonly pool: Querier;
    readonly logger: Logger;
    /** The time of each question. Absent: 30 s. */
    readonly limitMs?: number;
};

/** Who read the files. */
export type FileReader = {
    readonly analysisId: string;
    readonly session: AgentSession;
    /** The view and the folder of a step. The own files of a step get no name here. */
    readonly step?: { readonly view: ProjectView; readonly folder: string };
};

/** The questions about the files of one reader. */
export type ReadNames = {
    /** The answer to a question, or `undefined` for a refusal, an error, and an answer after the limit. An abort of `end` ends the wait, and it is no failure. */
    answerOf<T, E>(question: string, ask: (signal: AbortSignal) => ResultAsync<T, E>, end?: AbortSignal): Promise<T | undefined>;
    /** True after a question with no answer. */
    hasFailure(): boolean;
    /** The place of each path outside the folder of the own step. A path with no place has no entry. */
    placesIn(paths: ReadonlySet<string>): Promise<ReadonlyMap<string, Place>>;
    /** Asks the tables about each place whose name needs them, and gives what they and the other readers say of one. */
    evidenceAbout(args: {
        /** What an output of a step must be older than. `undefined`: nobody knows it, thus nobody can say which of these outputs speaks for a file. */
        readonly start: EvidenceReader | undefined;
        readonly placeAt: ReadonlyMap<string, Place>;
        readonly isNeeded: (path: string, place: Place) => boolean;
        /** The paths where the host has no file. */
        readonly absent: readonly string[];
        /** The paths whose file somebody got or saw. */
        readonly received: readonly string[];
        /** All whole reads of the reader, because each read of the same version of a file gets the same name. */
        readonly wholeReads: readonly WholeRead[];
    }): Promise<(place: Place) => Evidence>;
};

export function createReadNames(deps: ReadNamesDeps, reader: FileReader): ReadNames {
    const { readAccess, pool, logger, limitMs = QUESTION_LIMIT_MS } = deps;
    const { analysisId, session, step } = reader;
    let hasFailure = false;

    async function answerOf<T, E>(question: string, ask: (signal: AbortSignal) => ResultAsync<T, E>, end?: AbortSignal): Promise<T | undefined> {
        const limit = new AbortController();
        // A port of the host can throw before it gives a promise.
        const asked = Promise.resolve()
            .then(() => ask(limit.signal))
            .then((answer): { readonly value: T } | { readonly cause: unknown } => (answer.isOk() ? { value: answer.value } : { cause: answer.error }))
            .catch((cause: unknown) => ({ cause }));
        const inTime = await within(limitMs, asked, end);
        limit.abort();
        if (inTime === undefined && end?.aborted === true) return undefined;
        const answer = inTime ?? { cause: new Error(`no answer in ${String(limitMs)} ms`) };
        if ("value" in answer) return answer.value;
        hasFailure = true;
        logger.warn("a question about the files of a reader has no answer, thus their names are not known", { question, ...logger.errorFields(answer.cause) });
        return undefined;
    }

    async function placesIn(paths: ReadonlySet<string>): Promise<ReadonlyMap<string, Place>> {
        const listed = step === undefined ? [] : [{ analysisId, output: step.view.output }, ...step.view.siblings];
        const known = new Set(listed.flatMap(({ output }) => (output === null ? [] : [folderKey(output)])));
        const foldersOf = (file: ProjectFile | undefined): OutputFolder[] =>
            file === undefined
                ? []
                : possibleOutputFolders(file.path)
                      .map((folder) => ({ indexRootId: file.indexRootId, folder }))
                      .filter((folder) => !known.has(folderKey(folder)));
        const folders = new Map<string, OutputFolder>();
        for (const path of paths) {
            for (const folder of foldersOf(projectFileOf(path))) folders.set(folderKey(folder), folder);
            if (folders.size > FOLDER_LIMIT) break;
        }
        const outputs =
            folders.size === 0
                ? []
                : await answerOf("outputsIn", (signal) => {
                      if (folders.size > FOLDER_LIMIT) throw new Error(`the files are in more than ${String(FOLDER_LIMIT)} folders that can be of an analysis`);
                      return readAccess.outputsIn(session, [...folders.values()], signal);
                  });

        const placeOf = placesOf(analysisId, [...listed, ...(outputs ?? [])]);
        const indexRoots = new Set(step?.view.project.indexRoots.map(({ indexRootId }) => indexRootId));
        const analyses = new Set(listed.map((one) => one.analysisId));
        const isInStep = (path: string): boolean => step !== undefined && (path === step.folder || path.startsWith(`${step.folder}/`));
        const kindOf = (file: FilePlace, projectFile: ProjectFile | undefined): Place["kind"] => {
            if (outputs === undefined && foldersOf(projectFile).length > 0) return "folder-unknown";
            if (file.analysisId === undefined) return "of-the-project";
            if (file.analysisId === analysisId && isInStep(file.path)) return "own";
            return file.path.startsWith(`${RUNS_ROOT}/`) ? "of-a-step" : "of-an-analysis";
        };
        const places = new Map<string, Place>();
        for (const path of paths) {
            const file = placeOf(path);
            if (file === null) continue;
            const projectFile = projectFileOf(path);
            const kind = kindOf(file, projectFile);
            if (kind === "own" && projectFile === undefined) continue;
            const isRootInView =
                projectFile === undefined ? file.analysisId !== undefined && analyses.has(file.analysisId) : indexRoots.has(projectFile.indexRootId);
            places.set(path, { file, key: placeKey(file), kind, isInView: isRootInView && file.isRecord !== true, projectFile });
        }
        return places;
    }

    async function evidenceAbout({
        start,
        placeAt,
        isNeeded,
        absent: absentPaths,
        received,
        wholeReads,
    }: Parameters<ReadNames["evidenceAbout"]>[0]): Promise<(place: Place) => Evidence> {
        const placed = [...placeAt.values()];
        // Two paths of one file share a key, and each one can have the row that the name of the other one needs.
        const needed = new Set([...placeAt].flatMap(([path, place]) => (isNeeded(path, place) ? [place.key] : [])));
        const absent = new Set(absentPaths.map((path) => placeAt.get(path)?.key));
        const asked = placed.filter(({ key }) => needed.has(key));
        const ofAnalyses = asked.flatMap(({ file: { analysisId: maker, path } }) => (maker === undefined ? [] : [{ analysisId: maker, path }]));
        const ofProject = asked.flatMap(({ projectFile }) => projectFile ?? []);
        const ofListing = asked.flatMap(({ key, projectFile }) => (projectFile !== undefined && absent.has(key) ? [projectFile] : []));
        const [outputs, downloads, listed] = await Promise.all([
            ofAnalyses.length === 0 ? [] : answerOf("readEvidence", (signal) => queryReadEvidence(pool, start, ofAnalyses, signal)),
            ofProject.length === 0 ? [] : answerOf("downloads", (signal) => readDownloadSources(pool, ofProject, signal)),
            ofListing.length === 0 ? [] : answerOf("listedFiles", (signal) => queryListedFilePaths(pool, ofListing, signal)),
        ]);
        const keyOfPath = (path: string): string | undefined => placeAt.get(path)?.key;
        const keyAt = (file: ProjectFile): string | undefined => keyOfPath(pathOf(file));
        const outputAt = new Map(outputs?.map(({ output, ...file }) => [placeKey(file), output]));
        const downloadAt = new Map(downloads?.map((row) => [keyAt(row), row]));
        const shown = new Set([...(listed ?? []).map(keyAt), ...received.map(keyOfPath)]);
        const digests = new Map<string, string | undefined>();
        for (const { path, version, digest } of wholeReads) {
            const key = keyOf(keyOfPath(path), version);
            digests.set(key, digests.has(key) && digests.get(key) !== digest ? undefined : digest);
        }
        const inProject = new Set(placed.flatMap(({ key, projectFile }) => (projectFile === undefined ? [] : [key])));
        return ({ key, file }) => {
            const output = file.analysisId === undefined ? null : outputs && (outputAt.get(key) ?? null);
            const download = downloadAt.get(key) ?? (inProject.has(key) && downloads === undefined ? undefined : null);
            const isShown = shown.has(key) || output?.isFile === true || download != null;
            const isAnswered = output !== undefined && download !== undefined && (!inProject.has(key) || listed !== undefined);
            const digestAt = (version: string): string | undefined => digests.get(keyOf(key, version));
            return { hasFile: isShown || (isAnswered ? false : undefined), output, download, digestAt };
        };
    }

    return { answerOf, hasFailure: () => hasFailure, placesIn, evidenceAbout };
}

/**
 * The name of one read, or `undefined` for a path with no file. The first row that is true gives it.
 *
 * | Read | Name |
 * | --- | --- |
 * | The machine read it outside the view of the start of the step, or it is a record of the harness | unknown, `not-in-view` |
 * | In a folder that can be the output folder of an analysis, and nobody says if it is one | unknown, `no-answer` |
 * | A reason is all that somebody knows | unknown, with the reason |
 * | The host says `absent`, and a row or another reader shows a file there | unknown, `absent` |
 * | The host says `absent`, and a table that can show a file there gave no answer | unknown, `no-answer` |
 * | The host says `absent` | no read: the capture also reports an open that failed, and the listing of a folder |
 * | The host cannot say the version, it knows the version of now, and the downloads gave no answer | unknown, `no-answer` |
 * | The host cannot say the version, and a download placed the version of now | the version of now, because a download replaces no file |
 * | The host cannot say the version | unknown, `version-changed` when it knows the version of now, else `no-version` |
 * | A version that no entry can hold, or a file of the own step | unknown, `no-version` |
 * | A version of a file of an analysis, and nobody says if an output speaks for it, or if its step ended before the reader started | unknown, `no-answer` |
 * | A version | the output when one speaks for this version of the file, else the version |
 */
export function decide(
    { file, kind, isInView }: Place,
    by: By,
    answer: Answer,
    { hasFile, output, download, digestAt }: Evidence,
    reader: string,
): FileRead | undefined {
    const nameless = (reason: string): FileRead => fileOf(file, { kind: "unidentified", reason, received: { version: null }, reader });
    const versioned = (version: string, size: number | null): FileRead => {
        if (kind === "own" || version === "" || !isWellFormed(version)) return nameless("no-version");
        if (output === undefined) return nameless("no-answer");
        // The row of a file of a chat has no version before the host stored the file, and a host with no storage never gives one.
        const hasBytes = output !== null && output.hash !== null && output.hash === digestAt(version);
        const speaks = output !== null && (kind === "of-a-step" ? output.isLast : output.storedVersion === version || hasBytes);
        if (speaks === undefined) return nameless("no-answer");
        const item = speaks ? { item: output.path, hash: output.hash, sizeBytes: output.sizeBytes } : null;
        const received = { version, download: download?.version === version ? download.source : undefined };
        return fileOf(file, { kind: "read", item, size, received, reader });
    };
    if (by === "machine" && !isInView) return nameless("not-in-view");
    if (kind === "folder-unknown") return nameless("no-answer");
    switch (answer.kind) {
        case "unidentified":
            return nameless(answer.reason);
        case "absent":
            return hasFile === false ? undefined : nameless(hasFile === true ? "absent" : "no-answer");
        case "unknown":
            if (answer.now === undefined) return nameless("no-version");
            if (download === undefined) return nameless("no-answer");
            return download?.version === answer.now.version ? versioned(answer.now.version, answer.now.size) : nameless("version-changed");
        case "version":
            return versioned(answer.version, answer.size);
        default: {
            const exhaustive: never = answer;
            return exhaustive;
        }
    }
}

/** All parts of one file. A whole read with a digest wins over a part, the digest of two parts is not known, and nobody can add pages to bytes. */
export function joined(parts: readonly Part[]): Part {
    const [one = {}, ...others] = parts;
    if (others.length === 0) return one;
    const whole = parts.find(({ ranges, digest }) => ranges === undefined && digest !== undefined);
    if (whole !== undefined) return whole;
    const unit = one.ranges?.unit;
    if (unit === undefined || others.some(({ ranges }) => ranges?.unit !== unit)) return {};
    const spans: [number, number][] = [];
    for (const [first, last] of parts.flatMap(({ ranges }) => ranges?.spans ?? []).sort(([x], [y]) => x - y)) {
        const end = spans.at(-1);
        if (end !== undefined && first <= end[1] + 1) end[1] = Math.max(end[1], last);
        else spans.push([first, last]);
    }
    return spans.length <= SPAN_LIMIT ? { ranges: { unit, spans } } : {};
}

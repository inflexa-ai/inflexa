/**
 * The downloaded files of the eval project, and a scripted `download`.
 *
 * A download is a normal file of the project under `/project/{sourceId}/downloads/`. A step case writes its files on
 * disk, and its real file tools read them. A conversation case and a planner case have no disk, thus
 * {@link projectFileTools} answers their file tools from the same record. The data profile names each file, as the
 * profile of a real project does.
 */

import type { StudyProfile } from "./project.js";
import { posix } from "node:path";

import { makeFakeWorkspaceFs } from "@inflexa-ai/harness/agents/sandbox/__fixtures__/deps.js";
import { CURATED_DATASETS, unknownDatasetError } from "@inflexa-ai/harness/downloads/datasets.js";
import { parseUnknownRecord } from "@inflexa-ai/harness/lib/unknown-containers.js";
import type { FileHitType } from "@inflexa-ai/harness/state/file-search.js";
import type { DownloadedItem, DownloadToolBase } from "@inflexa-ai/harness/tools/downloads/download.js";

import type { ScriptedResult, ToolScript } from "./agent.js";
import { evalProjectView, SOURCE_ID } from "./project.js";

/** The download folder of the project, as an agent reads it. */
export const DOWNLOADS = `/project/${SOURCE_ID}/downloads`;

/** A file of the project: its text, or its text with the size on disk. */
export type ProjectFile = string | { readonly text: string; readonly bytes: number };

/** Files of the download folder, by path below it. */
export type ProjectFiles = Readonly<Record<string, ProjectFile>>;

function textOf(file: ProjectFile): string {
    return typeof file === "string" ? file : file.text;
}

function bytesOf(file: ProjectFile): number {
    return typeof file === "string" ? Buffer.byteLength(file) : file.bytes;
}

/** The files of `store` as the staged files of a sandbox case, by their `/project/...` path. */
export function stagedDownloads(store: ProjectFiles): Record<string, string> {
    return Object.fromEntries(Object.entries(store).map(([path, file]) => [`${DOWNLOADS}/${path}`, textOf(file)]));
}

/** `profile` with one entry for each file of `store`. */
export function withDownloads(profile: StudyProfile, store: ProjectFiles): StudyProfile {
    const described = Object.keys(store).map((path): StudyProfile["files"][number] => {
        const name = posix.basename(path);
        const extension = name.replace(/\.gz$/, "").split(".").at(-1) ?? "";
        return { path: `downloads/${path}`, description: `Reference file ${name}`, kind: "reference", format: extension.toUpperCase() };
    });
    return { ...profile, files: [...profile.files, ...described] };
}

/** `workspace_search` over `store`: a hit for each file whose path or text holds a word of the query. */
export function searchDownloads(store: ProjectFiles): ToolScript {
    return (input) => {
        const query = String(parseUnknownRecord(input)?.query ?? "").toLowerCase();
        const words = query.split(/[^a-z0-9]+/).filter((word) => word.length > 2);
        const results = Object.entries(store).flatMap(([path, file]) => {
            const searched = `${path} ${textOf(file)}`.toLowerCase();
            const matched = words.filter((word) => searched.includes(word)).length;
            if (matched === 0) return [];
            return [
                {
                    path: `${DOWNLOADS}/${path}`,
                    type: "project-file" satisfies FileHitType,
                    match: "semantic",
                    score: matched / words.length,
                    description: `Reference file ${posix.basename(path)}`,
                },
            ];
        });
        return { ok: { results: results.sort((a, b) => b.score - a.score) } };
    };
}

/** The answer of a file tool to a file that the profile names and that the case gives no text of. */
const NO_TEXT: ScriptedResult = { error: "This tool is not available now." };

/**
 * The file tools over `store` and the input files of `inputs`, by path below the source, for an agent of a case with no
 * disk. An input shows in a listing with its size and has no text. A listing without the inputs that the profile names
 * makes a planner report them as missing.
 */
export function projectFileTools(store: ProjectFiles, inputs: readonly string[] = []): Readonly<Record<string, ToolScript>> {
    const unread = new Set(inputs.map((path) => `/project/${SOURCE_ID}/${path}`));
    const files = new Map<string, ProjectFile>([
        ...[...unread].map((path): [string, ProjectFile] => [path, { text: "", bytes: 18_204_331 }]),
        ...Object.entries(store).map(([path, file]): [string, ProjectFile] => [`${DOWNLOADS}/${path}`, file]),
    ]);
    const pathOf = (input: unknown): string => posix.normalize(String(parseUnknownRecord(input)?.path ?? "")).replace(/\/$/, "");
    const under = (path: string): [string, ProjectFile][] => [...files].filter(([file]) => file === path || file.startsWith(`${path}/`));
    return {
        list_files: (input): ScriptedResult => {
            const path = pathOf(input);
            const entries = new Map<string, { name: string; type: "file" | "directory"; size?: number }>();
            for (const [file, content] of under(path)) {
                const [name = "", ...rest] = file.slice(path.length + 1).split("/");
                if (name !== "") entries.set(name, rest.length === 0 ? { name, type: "file", size: bytesOf(content) } : { name, type: "directory" });
            }
            return entries.size === 0 ? { ok: { status: "not_found", path } } : { ok: { status: "ok", path, entries: [...entries.values()] } };
        },
        file_stat: (input): ScriptedResult => {
            const path = pathOf(input);
            const file = files.get(path);
            if (file !== undefined) return { ok: { status: "ok", path, type: "file", size: bytesOf(file) } };
            return { ok: under(path).length === 0 ? { status: "not_found", path } : { status: "ok", path, type: "directory", size: 0 } };
        },
        read_file: (input): ScriptedResult => {
            const path = pathOf(input);
            const file = files.get(path);
            if (unread.has(path)) return NO_TEXT;
            return { ok: file === undefined ? { status: "not_found", path } : { status: "ok", path, mode: "full", content: textOf(file) } };
        },
        grep: (input): ScriptedResult => {
            const path = pathOf(input);
            if (unread.has(path)) return NO_TEXT;
            const pattern = String(parseUnknownRecord(input)?.pattern ?? "");
            let expression: RegExp;
            try {
                expression = new RegExp(pattern, parseUnknownRecord(input)?.ignoreCase === true ? "i" : "");
            } catch (cause) {
                return { ok: { status: "invalid_pattern", pattern, error: String(cause) } };
            }
            const searched = under(path);
            if (searched.length === 0) return { ok: { status: "not_found", path } };
            const matches = searched.flatMap(([file, content]) =>
                textOf(content)
                    .split("\n")
                    .flatMap((preview, index) => (expression.test(preview) ? [{ file, line: index + 1, preview: preview.slice(0, 200) }] : [])),
            );
            return { ok: matches.length === 0 ? { status: "no_matches", path, pattern } : { status: "ok", path, pattern, matches } };
        },
        workspace_search: searchDownloads(store),
    };
}

/** The project path of a downloaded URL: the host, then the path of the URL. */
export function downloadedPathOf(url: string): string {
    const parsed = new URL(url);
    return `${DOWNLOADS}/${parsed.hostname.toLowerCase()}${decodeURIComponent(parsed.pathname)}`;
}

/** The archives that `extract` unpacks into a folder beside them. */
const ARCHIVE_SUFFIXES = [".tar.gz", ".tgz", ".tar", ".zip"];

/** The folder that a download extracts an archive at `path` into, or `undefined` for a file that is not an archive. */
export function extractedDirOf(path: string): string | undefined {
    const suffix = ARCHIVE_SUFFIXES.find((candidate) => path.toLowerCase().endsWith(candidate));
    return suffix === undefined ? undefined : path.slice(0, -suffix.length);
}

/** The sources that a `download` call names: its URLs, or its accession, its repository, or its dataset. */
export function downloadSources(input: unknown): readonly string[] {
    const source = parseUnknownRecord(parseUnknownRecord(input)?.source) ?? {};
    if (Array.isArray(source.urls)) return source.urls.filter((url): url is string => typeof url === "string");
    const [named] = [source.accession, source.repository, source.name].filter((value): value is string => typeof value === "string");
    return named === undefined ? [] : [named];
}

/** The folder of a curated dataset in the project, or `undefined` for a name that is not one. */
export function datasetDirOf(name: string): string | undefined {
    const dataset = CURATED_DATASETS.find((candidate) => candidate.name === name.trim().toLowerCase());
    return dataset === undefined ? undefined : `${DOWNLOADS}/${dataset.name}`;
}

/** The answer of `download` to one source: its files, or the error of the tool. */
export type DownloadAnswer = { readonly status: "downloaded" } | { readonly status: "failed"; readonly error: string };

/** `download`, with the answer of `answer` for each source. The default downloads each source. */
export function downloadTool(answer: (source: string) => DownloadAnswer = () => ({ status: "downloaded" })): ToolScript {
    return (input): ScriptedResult => {
        const source = parseUnknownRecord(parseUnknownRecord(input)?.source) ?? {};
        const [first] = downloadSources(input);
        if (first === undefined) return { error: "the call gives no source" };
        const reply = answer(first);
        switch (source.kind) {
            case "urls":
                return urlDownloads(downloadSources(input), source.extract === true, answer);
            case "dataset": {
                const dataset = CURATED_DATASETS.find((candidate) => candidate.name === first.trim().toLowerCase());
                if (dataset === undefined) return { error: unknownDatasetError(first) };
                if (reply.status === "failed") return { error: reply.error };
                const dir = `${DOWNLOADS}/${dataset.name}`;
                const paths = dataset.files.map((file) => `${dir}/${file.path}`);
                const notes = [`license: ${dataset.license}`, ...dataset.files.map((file) => `${file.path}: ${file.contents}`)];
                return downloaded([{ source: dataset.name, status: "downloaded", path: dir, files: paths.length, bytes: 1_048_576, paths, notes }]);
            }
            default: {
                if (reply.status === "failed") return { error: reply.error };
                const path = source.kind === "github" ? `${DOWNLOADS}/github.com/${first}@0a1b2c3d` : `${DOWNLOADS}/${first}`;
                return downloaded([{ source: first, status: "downloaded", path, files: 1, bytes: 1_048_576, paths: [`${path}/${posix.basename(first)}.txt`] }]);
            }
        }
    };
}

function downloaded(downloads: readonly DownloadedItem[]): ScriptedResult {
    return { ok: { downloads } };
}

function urlDownloads(urls: readonly string[], extract: boolean, answer: (url: string) => DownloadAnswer): ScriptedResult {
    const invalid = urls.find((url) => !URL.canParse(url) || new URL(url).protocol !== "https:");
    if (invalid !== undefined) return { error: `${invalid} is not a valid HTTPS URL` };
    const hosts = new Set(urls.map((url) => new URL(url).hostname.toLowerCase()));
    if (hosts.size > 1) return { error: `a call downloads from one host, and the URLs name ${[...hosts].join(" and ")}. Make one call for each host.` };
    return downloaded(
        urls.map((url): DownloadedItem => {
            const reply = answer(url);
            if (reply.status === "failed") return { source: url, status: "failed", error: reply.error };
            const path = downloadedPathOf(url);
            const folder = extract ? extractedDirOf(path) : undefined;
            if (folder === undefined) return { source: url, status: "downloaded", path, files: 1, bytes: 1_048_576 };
            return { source: url, status: "downloaded", path: folder, files: 1, bytes: 1_048_576, paths: [`${folder}/${posix.basename(folder)}`] };
        }),
    );
}

function refuse(): never {
    throw new Error("an eval downloads nothing");
}

/**
 * What the real `download` reads before its ask: a ledger with no row, and no network. A GEO accession and a repository
 * thus resolve to nothing, and only a URL and a dataset reach their ask.
 */
export const evalDownloads: DownloadToolBase = {
    options: { port: { folderOf: refuse, filesComplete: refuse } },
    // The tool reads only the rows of its answer.
    pool: { query: () => Promise.resolve({ rows: [], rowCount: 0 }), connect: refuse },
    resolveProjectView: () => Promise.resolve(evalProjectView()),
    readAccess: makeFakeWorkspaceFs().readAccess,
    // A host with no address fails a lookup as a dead network does. A throw ends the trial.
    network: { resolveHost: () => Promise.resolve([]), request: refuse, pause: refuse },
};

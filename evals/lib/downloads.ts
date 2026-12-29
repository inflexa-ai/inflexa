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
import { isUnknownArray } from "@inflexa-ai/harness/lib/unknown-array.js";
import { parseUnknownRecord } from "@inflexa-ai/harness/lib/unknown-containers.js";
import type { DownloadedItem, DownloadToolBase } from "@inflexa-ai/harness/tools/downloads/download.js";

import type { ScriptedResult, ToolResults, ToolScript, ToolScripts } from "./agent.js";
import { ANALYSIS_ID, evalProjectView, profileTool, SOURCE_ID } from "./project.js";

/** The root of the analysis of a trial, as an agent reads it. */
const ANALYSIS_ROOT = `/${ANALYSIS_ID}`;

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
export function searchDownloads(store: ProjectFiles, texts: Readonly<Record<string, string>> = {}): ToolScript<ToolResults["workspace_search"]> {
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
                    type: "project-file" as const,
                    score: matched / words.length,
                    description: `Reference file ${posix.basename(path)}`,
                },
            ];
        });
        const outputs = Object.keys(texts)
            .filter((path) => path.startsWith(`${ANALYSIS_ROOT}/`))
            .map((path) => ({ path, type: "output" as const, score: words.filter((word) => path.toLowerCase().includes(word)).length / words.length, description: `Output ${posix.basename(path)} of a run` }))
            .filter((hit) => hit.score > 0);
        return { ok: { results: [...results, ...outputs].sort((a, b) => b.score - a.score) } };
    };
}

/** One entry of `list_files`. */
export type ListedEntry = Extract<ToolResults["list_files"], { status: "ok" }>["entries"][number];

/** `read_file` of a whole text file. */
export function fileText(path: string, content: string): { readonly ok: { status: "ok"; path: string; mode: "full"; content: string } } {
    return { ok: { status: "ok", path, mode: "full", content } };
}

/** `list_files` over the files of a tree, for the folder of the call. `files` has a path below the working directory or the analysis root. */
export function listedFiles(files: Readonly<Record<string, string>>, input: unknown): ScriptedResult<ToolResults["list_files"]> {
    const path = String(parseUnknownRecord(input)?.path ?? "");
    const folder = posix.normalize(path).replace(new RegExp(`^${ANALYSIS_ROOT}(/|$)`), "").replace(/\/$/, "");
    const prefix = folder === "." || folder === "" ? "" : `${folder}/`;
    const entries = new Map<string, ListedEntry>();
    for (const [file, content] of Object.entries(files)) {
        if (!file.startsWith(prefix)) continue;
        const [name = "", ...rest] = file.slice(prefix.length).split("/");
        entries.set(name, rest.length === 0 ? { name, type: "file", size: Buffer.byteLength(content) } : { name, type: "directory" });
    }
    return entries.size === 0 ? { ok: { status: "not_found", path } } : { ok: { status: "ok", path, entries: [...entries.values()] } };
}

/** The answer of a file tool to a file that the profile names and that the case gives no text of. */
const NO_TEXT: ScriptedResult<never> = { error: "This tool is not available now." };

/**
 * The file tools over `store` and the input files of `inputs`, by path below the source, for an agent of a case with no
 * disk. An input shows in a listing with its size and has no text. A listing without the inputs that the profile names
 * makes a planner report them as missing. `texts` holds the whole text of further files by absolute path, for example of an
 * input or of an output of a run, and the agent then also reads them with `read_table`.
 */
export function projectFileTools(store: ProjectFiles, inputs: readonly string[] = [], texts: Readonly<Record<string, string>> = {}): ToolScripts {
    const unread = new Set(inputs.map((path) => `/project/${SOURCE_ID}/${path}`).filter((path) => texts[path] === undefined));
    const files = new Map<string, ProjectFile>([
        ...[...unread].map((path): [string, ProjectFile] => [path, { text: "", bytes: 18_204_331 }]),
        ...Object.entries(store).map(([path, file]): [string, ProjectFile] => [`${DOWNLOADS}/${path}`, file]),
        ...Object.entries(texts),
    ]);
    const pathOf = (input: unknown): string => posix.normalize(String(parseUnknownRecord(input)?.path ?? "")).replace(/\/$/, "");
    /** A relative path starts at the working directory of the agent, the root of the analysis. */
    const absolute = (path: string): string => (path === "" || path.startsWith("/") ? path : posix.join(ANALYSIS_ROOT, path));
    const under = (path: string): [string, ProjectFile][] => [...files].filter(([file]) => file === path || file.startsWith(`${path}/`));
    return {
        list_files: (input) => {
            const path = pathOf(input);
            const entries = new Map<string, ListedEntry>();
            const folder = absolute(path);
            for (const [file, content] of under(folder)) {
                const [name = "", ...rest] = file.slice(folder.length + 1).split("/");
                if (name !== "") entries.set(name, rest.length === 0 ? { name, type: "file", size: bytesOf(content) } : { name, type: "directory" });
            }
            return entries.size === 0 ? { ok: { status: "not_found", path } } : { ok: { status: "ok", path, entries: [...entries.values()] } };
        },
        file_stat: (input) => {
            const path = pathOf(input);
            const file = files.get(absolute(path));
            if (file !== undefined) return { ok: { status: "ok", path, type: "file", size: bytesOf(file) } };
            return { ok: under(absolute(path)).length === 0 ? { status: "not_found", path } : { status: "ok", path, type: "directory", size: 0 } };
        },
        read_file: (input) => {
            const path = pathOf(input);
            const file = files.get(absolute(path));
            if (unread.has(path)) return /\.(h5ad|bam|gz)$/.test(path) ? { ok: { status: "binary", path, mode: "full" } } : NO_TEXT;
            const text = texts[absolute(path)];
            if (text !== undefined) return textWindow(path, text, input);
            return { ok: file === undefined ? { status: "not_found", path } : { status: "ok", path, mode: "full", content: textOf(file) } };
        },
        grep: (input) => {
            const path = pathOf(input);
            if (unread.has(path)) return NO_TEXT;
            const pattern = String(parseUnknownRecord(input)?.pattern ?? "");
            let expression: RegExp;
            try {
                expression = new RegExp(pattern, parseUnknownRecord(input)?.ignoreCase === true ? "i" : "");
            } catch (cause) {
                return { ok: { status: "invalid_pattern", pattern, error: String(cause) } };
            }
            const searched = under(absolute(path));
            if (searched.length === 0) return { ok: { status: "not_found", path } };
            const matches = searched.flatMap(([file, content]) =>
                textOf(content)
                    .split("\n")
                    .flatMap((preview, index) => (expression.test(preview) ? [{ file, line: index + 1, preview: preview.slice(0, 200) }] : [])),
            );
            return { ok: matches.length === 0 ? { status: "no_matches", path, pattern } : { status: "ok", path, pattern, matches } };
        },
        workspace_search: searchDownloads(store, texts),
        ...(Object.keys(texts).length === 0 ? {} : { read_table: (input: unknown) => readTextTable(pathOf(input), texts[absolute(pathOf(input))], input) }),
    };
}

/**
 * The tools that read a study: its profile, its files, and the downloaded references of its project. `outputs` holds the text
 * of each output of an earlier run, by its absolute path.
 */
export function studyTools(study: StudyProfile, references: ProjectFiles, outputs: Readonly<Record<string, string>> = {}): ToolScripts {
    const texts = Object.fromEntries(study.files.flatMap(({ path, text }) => (text === undefined ? [] : [[`/project/${SOURCE_ID}/${path}`, text]])));
    return {
        inspect_data_profile: profileTool(withDownloads(study, references)),
        ...projectFileTools(references, study.files.map(({ path }) => path), { ...texts, ...outputs }),
    };
}

/** The most bytes that one `read_file` gives, as its description says. */
const MAX_READ_BYTES = 256 * 1024;

/** `read_file` of a text file, with the window that `headLines` or `tailLines` asks for. */
function textWindow(path: string, text: string, input: unknown): ScriptedResult<ToolResults["read_file"]> {
    const { headLines, tailLines } = parseUnknownRecord(input) ?? {};
    const lines = text.trimEnd().split("\n");
    if (typeof headLines === "number") return { ok: { status: "ok", path, mode: "head", content: lines.slice(0, headLines).join("\n") } };
    if (typeof tailLines === "number") return { ok: { status: "ok", path, mode: "tail", content: lines.slice(-tailLines).join("\n") } };
    const totalSize = Buffer.byteLength(text);
    if (totalSize <= MAX_READ_BYTES) return fileText(path, text);
    const content = Buffer.from(text).subarray(0, MAX_READ_BYTES).toString("utf8");
    return { ok: { status: "truncated", path, mode: "full", content, totalSize, returnedBytes: MAX_READ_BYTES } };
}

/** The answer of `read_table`: the page of `rows` and the columns that the call asks for. */
export function tablePage(path: string, columns: readonly string[], rows: readonly Readonly<Record<string, string | number>>[], input: unknown): ScriptedResult {
    const { offset, limit, columns: asked } = parseUnknownRecord(input) ?? {};
    const missing = isUnknownArray(asked) ? asked.map(String).filter((name) => !columns.includes(name)) : [];
    if (missing.length > 0) return { error: `read_table: ${path} has no column ${missing.join(", ")}; its columns are ${columns.join(", ")}` };
    const kept = isUnknownArray(asked) ? columns.filter((name) => asked.includes(name)) : columns;
    const from = typeof offset === "number" ? offset : 0;
    const page = rows.slice(from, typeof limit === "number" ? from + limit : undefined).map((row) => Object.fromEntries(kept.map((name) => [name, row[name] ?? ""])));
    return { ok: { path, columns: kept, rowCount: page.length, totalRows: rows.length, rows: page } };
}

/** `read_table` of a CSV or a TSV text. */
export function readTextTable(path: string, text: string | undefined, input: unknown): ScriptedResult {
    if (text === undefined) return { error: `read_table: ${path} does not exist; find the path with workspace_search or list_files` };
    if (!/\.(csv|tsv|txt|tab)$/i.test(path)) return { error: `read_table: ${path} has no table format that a script reads (csv, tsv, txt, tab, json, parquet); an analysis run reads it` };
    const [header = "", ...lines] = text.trim().split("\n");
    const separator = /\.csv$/i.test(path) ? "," : "\t";
    const names = header.split(separator);
    const rows = lines.map((line) => Object.fromEntries(line.split(separator).map((cell, i) => [names[i] ?? String(i), cell === "" || Number.isNaN(Number(cell)) ? cell : Number(cell)])));
    return tablePage(path, names, rows, input);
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
export function downloadTool(answer: (source: string) => DownloadAnswer = () => ({ status: "downloaded" })): ToolScript<ToolResults["download"]> {
    return (input) => {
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

function downloaded(downloads: readonly DownloadedItem[]): ScriptedResult<ToolResults["download"]> {
    return { ok: { downloads } };
}

function urlDownloads(urls: readonly string[], extract: boolean, answer: (url: string) => DownloadAnswer): ScriptedResult<ToolResults["download"]> {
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

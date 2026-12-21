/**
 * `download`: the one tool that brings files of the internet into the project.
 *
 * A call resolves its source to jobs. A job gives one file or one folder that belongs together, and it has a key in the
 * download ledger. Each job writes into a hidden partial folder of the download folder, moves its files into place only
 * when each of them is complete, and gives them to the host, which makes them files of the project.
 */

import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { createGunzip } from "node:zlib";

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import { analysisScopeOf } from "../../auth/types.js";
import { CURATED_DATASETS, unknownDatasetError, type CuratedDataset } from "../../downloads/datasets.js";
import { listSeries, parseSeriesAccession, seriesBytes, type SeriesListing } from "../../downloads/geo.js";
import {
    copyRepository,
    DEFAULT_GITHUB_LIMITS,
    GITHUB_HOST,
    pathInDirectory,
    selectRepository,
    type GithubToken,
    type RepositoryRequest,
    type RepositorySelection,
} from "../../downloads/github.js";
import { isKnownHost, KNOWN_DOWNLOAD_HOSTS } from "../../downloads/known-hosts.js";
import type { CompletedPlace, ProjectDownloadOptions } from "../../downloads/port.js";
import {
    ByteAllowance,
    DEFAULT_NETWORK_OPTS,
    dispositionName,
    firstHeader,
    hostOf,
    isSafeSegment,
    transferFile,
    withFolderListing,
    type NetworkOpts,
} from "../../downloads/request.js";
import type { DownloadSource } from "../../downloads/source.js";
import { formatBytes } from "../../input-scan/scan.js";
import { createNoopLogger } from "../../lib/console-logger.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { computeSha256File } from "../../lib/fs-helpers.js";
import { isAbsent } from "../../lib/fs-result.js";
import { passGate } from "../../lib/hooks.js";
import type { Logger } from "../../lib/logger.js";
import { errorMessageOf } from "../../lib/thrown.js";
import { bindSessionEmit, type ProvenanceSeam } from "../../provenance/seam.js";
import type { Querier } from "../../state/db.js";
import { findDownload, writeDownloads } from "../../state/downloads.js";
import { resolveProjectViewOf, type ResolveProjectView, type ViewSession } from "../../workspace/project-view.js";
import { toIndexRootFilePath } from "../../workspace/read-access.js";
import type { AskRequest } from "../approval/contract.js";
import { defineTool, type Tool, type ToolContext, type ToolError } from "../define-tool.js";
import { archiveKindOf, describeExtractRefusal, extractTarStream, extractZipStream, type ExtractOpts } from "../script/archive.js";

export const DOWNLOAD_TOOL_ID = "download";

const MAX_URLS = 20;
const MAX_ARCHIVE_FILES = 50_000;
/** A GEO Series over this size asks the person. */
const SERIES_ASK_BYTES = 32 * 1024 ** 3;
const PROGRESS_INTERVAL_MS = 2_000;
const RESULT_MAX_PATHS = 50;
/** The time to resolve a source before its ask. */
const PLAN_TIMEOUT_MS = 120_000;
const PARTIAL_PREFIX = ".download-";
const PARTIAL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** The plans that wait between an ask and its call. A rejected ask never reads its plan, thus the oldest one goes. */
const MAX_WAITING_PLANS = 100;

const sourceSchema = z.discriminatedUnion("kind", [
    z.object({
        kind: z.literal("urls"),
        urls: z.array(z.string().min(1).max(2048)).min(1).max(MAX_URLS).describe("HTTPS URLs of files, all on one host."),
        extract: z
            .boolean()
            .optional()
            .describe("Extract each tar, tar.gz, tgz, or zip file into a folder beside it, and keep no archive. A gzip file of one file stays compressed."),
    }),
    z.object({ kind: z.literal("geo"), accession: z.string().min(4).describe("A GEO Series, for example GSE12345. Gives its processed files, no raw reads.") }),
    z.object({
        kind: z.literal("github"),
        repository: z.string().min(3).describe("The repository as owner/repo, for example nf-core/rnaseq."),
        ref: z.string().min(1).optional().describe("A branch, a tag, or a commit SHA. Absent: the default branch."),
        directory: z.string().optional().describe("The directory of the repository to copy. Absent: the whole repository."),
    }),
    z.object({
        kind: z.literal("dataset"),
        name: z
            .string()
            .min(1)
            .describe(`The name of a curated reference dataset: ${CURATED_DATASETS.map((dataset) => dataset.name).join(", ")}.`),
    }),
]);

const inputSchema = z.object({ source: sourceSchema });

type DownloadInput = z.infer<typeof inputSchema>;
type SourceInput = DownloadInput["source"];

export type DownloadedItem = {
    /** The URL, the accession, the repository at its commit, or the name of the dataset. */
    readonly source: string;
    /** `reused`: the project has the files of an earlier download of this source. */
    readonly status: "downloaded" | "reused" | "failed";
    /** The file or the folder, as `/project/...`. */
    readonly path?: string;
    readonly files?: number;
    readonly bytes?: number;
    /** The first files of a folder, as `/project/...`. */
    readonly paths?: readonly string[];
    readonly notes?: readonly string[];
    readonly error?: string;
};

export type DownloadOutput = { readonly downloads: readonly DownloadedItem[] };

export type DownloadToolDeps = {
    readonly options: ProjectDownloadOptions;
    readonly pool: Querier;
    readonly resolveProjectView: ResolveProjectView;
    readonly githubToken: GithubToken;
    readonly provenance?: ProvenanceSeam;
    readonly logger?: Logger;
    /** A test gives a local network, a fixed clock, and its own datasets. */
    readonly network?: NetworkOpts;
    readonly now?: () => number;
    readonly datasets?: readonly CuratedDataset[];
};

/** A file that a job wrote into its partial folder, with its place in the download folder. */
type ArrivedFile = {
    readonly temp: string;
    readonly target: readonly string[];
    readonly sizeBytes: number;
    readonly sha256: string;
    readonly source: DownloadSource;
};

type Arrived = {
    readonly files: readonly ArrivedFile[];
    /** The folder that holds each file, in the download folder. Absent for a job that gives one file. */
    readonly folder?: readonly string[];
    readonly notes: readonly string[];
};

type JobContext = {
    readonly partial: string;
    readonly allowance: ByteAllowance;
    readonly signal: AbortSignal;
    readonly progress: ReportProgress;
};

/** One file or one folder that lands together. */
type Job = {
    readonly label: string;
    /** The key of the request in the download ledger. */
    readonly requestKey: string;
    /** What the result says of the source, also when the project has it. */
    readonly notes?: readonly string[];
    readonly run: (ctx: JobContext) => Promise<Result<Arrived, string>>;
};

type Plan = {
    readonly jobs: readonly Job[];
    /** The question for the person. Absent: the plan runs with no ask. */
    readonly ask?: AskRequest;
};

/** One line of progress. A forced line goes out at once, and another line waits for the end of the interval since the last line. */
type ReportProgress = (text: string, force: boolean) => void;

function progressReporter(ctx: ToolContext, now: () => number): ReportProgress {
    let last = Number.NEGATIVE_INFINITY;
    return (text, force) => {
        const at = now();
        if (!force && at - last < PROGRESS_INTERVAL_MS) return;
        last = at;
        const data = { id: `progress-${ctx.invocationId}`, toolUseId: ctx.invocationId, text };
        // A lost line of progress changes nothing, and the transfer does not wait for the stream.
        void Promise.resolve(ctx.emit({ type: "data-tool-progress", source: ctx.session.provenance, data })).catch(() => undefined);
    };
}

function describeRepository({ repository, ref, directory }: RepositoryRequest): string {
    return `${repository}${ref === undefined ? "" : `@${ref}`}${directory === undefined ? "" : ` ${directory}`}`;
}

type CheckedUrl = { readonly url: URL; readonly key: string; readonly folder: readonly string[]; readonly name: string };

/** A segment that a listing and a sandbox show: with no leading dot. */
function visibleSegment(segment: string): string {
    let start = 0;
    while (segment.charAt(start) === ".") start += 1;
    return segment.slice(start);
}

function checkUrl(raw: string): Result<CheckedUrl, string> {
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        return err(`${raw} is not a valid URL`);
    }
    if (url.protocol !== "https:") return err(`${raw} does not use HTTPS`);
    if (url.username !== "" || url.password !== "") return err(`${raw} carries credentials`);
    url.hash = "";
    const segments: string[] = [];
    for (const encoded of url.pathname.split("/").slice(1)) {
        let segment: string;
        try {
            segment = visibleSegment(decodeURIComponent(encoded));
        } catch {
            return err(`${raw} has a path segment that does not decode`);
        }
        if (!isSafeSegment(segment)) return err(`${raw} has a path segment that gives no file name`);
        segments.push(segment);
    }
    const name = segments.pop();
    if (name === undefined) return err(`${raw} names no file`);
    return ok({ url, key: url.toString(), folder: [hostOf(url), ...segments], name });
}

/** The checked URLs of a call, or the reason that the call is refused before any request. */
function checkUrls(urls: readonly string[]): Result<{ readonly host: string; readonly urls: readonly CheckedUrl[] }, string> {
    const checked: CheckedUrl[] = [];
    for (const raw of urls) {
        const one = checkUrl(raw);
        if (one.isErr()) return err(one.error);
        checked.push(one.value);
    }
    const [host, ...others] = new Set(checked.map((one) => hostOf(one.url)));
    if (host === undefined) return err("the call gives no URL");
    if (others.length > 0) return err(`a call downloads from one host, and the URLs name ${[host, ...others].join(" and ")}. Make one call for each host.`);
    return ok({ host, urls: checked });
}

const ARCHIVE_SUFFIXES = [".tar.gz", ".tgz", ".tar", ".zip"];

function withoutArchiveSuffix(name: string): string {
    const suffix = ARCHIVE_SUFFIXES.find((candidate) => name.toLowerCase().endsWith(candidate));
    return suffix === undefined ? name : name.slice(0, -suffix.length);
}

function transferProgress(ctx: JobContext, label: string): (written: number, total: number | undefined) => void {
    return (written, total) =>
        ctx.progress(total === undefined ? `${label}: ${formatBytes(written)}` : `${label}: ${formatBytes(written)} of ${formatBytes(total)}`, written === 0);
}

function countNote(count: number, one: string, many: string): string[] {
    return count === 0 ? [] : [`${count} ${count === 1 ? one : many}`];
}

/** Extract a complete archive into a folder of its own below the partial folder, and remove the archive. */
async function extractArchive(
    archive: { readonly host: string; readonly kind: "zip" | "tar" | "tar-gzip"; readonly sizeBytes: number },
    folder: readonly string[],
    source: DownloadSource,
    ctx: JobContext,
): Promise<Result<Arrived, string>> {
    const dest = `${archive.host}.d`;
    await mkdir(dest);
    ctx.allowance.giveBack(archive.sizeBytes);
    let hidden = 0;
    const opts: ExtractOpts = {
        place: (segments) => {
            if (!segments.some((segment) => segment.startsWith("."))) return segments;
            hidden += 1;
            return null;
        },
        maxFiles: MAX_ARCHIVE_FILES,
        byteRefusal: (bytes, fileBytes) => ctx.allowance.refusal(fileBytes, bytes),
    };
    const file = createReadStream(archive.host);
    let extracted;
    try {
        if (archive.kind === "tar-gzip") {
            const gunzip = createGunzip();
            file.on("error", (cause) => gunzip.destroy(cause));
            extracted = await extractTarStream(file.pipe(gunzip), dest, opts);
        } else {
            extracted = await (archive.kind === "tar" ? extractTarStream(file, dest, opts) : extractZipStream(file, dest, opts));
        }
    } catch (cause) {
        return err(`the extraction failed: ${errorMessageOf(cause) ?? "the archive did not read"}`);
    } finally {
        file.destroy();
    }
    if (extracted.isErr()) return err(`the extraction failed: ${describeExtractRefusal(extracted.error)}`);
    await rm(archive.host, { force: true });
    const { files, skippedLinks, clashes } = extracted.value;
    for (const { sizeBytes } of files) ctx.allowance.take(sizeBytes);
    if (files.length === 0) return err("the archive holds no file that an agent can read");
    return ok({
        folder,
        files: files.map((entry) => {
            const segments = entry.path.split("/");
            return { temp: join(dest, ...segments), target: [...folder, ...segments], sizeBytes: entry.sizeBytes, sha256: entry.sha256, source };
        }),
        notes: [
            ...countNote(hidden, "hidden entry was not written", "hidden entries were not written"),
            ...countNote(skippedLinks, "link was not written", "links were not written"),
            ...countNote(clashes, "file has the name of another file and was not written", "files have the name of another file and were not written"),
        ],
    });
}

/** The jobs that run now, by their folder and their key, thus two calls for one source in one process make one transfer. */
const running = new Map<string, Promise<unknown>>();

async function alone<T>(key: string, work: () => Promise<T>): Promise<T> {
    for (let earlier = running.get(key); earlier !== undefined; earlier = running.get(key)) await earlier.catch(() => undefined);
    const current = work();
    running.set(key, current);
    try {
        return await current;
    } finally {
        running.delete(key);
    }
}

/** Remove the partial folders that a stop of the process left. */
async function removeOldPartials(folder: string, now: number): Promise<void> {
    for (const name of await readdir(folder)) {
        if (!name.startsWith(PARTIAL_PREFIX)) continue;
        const facts = await stat(join(folder, name)).catch(() => null);
        if (facts !== null && now - facts.mtimeMs > PARTIAL_MAX_AGE_MS) await rm(join(folder, name), { recursive: true, force: true });
    }
}

/** The real path of `path`, or of its nearest folder above that exists. */
async function nearestRealPath(path: string): Promise<string> {
    for (let current = path; ; current = dirname(current)) {
        try {
            return await realpath(current);
        } catch (cause) {
            if (!isAbsent(cause) || dirname(current) === current) throw cause;
        }
    }
}

/** `true` when an equal file is at the target already, `false` when the target is free, or the reason that the file cannot land. */
async function targetHolds(realFolder: string, host: string, file: ArrivedFile): Promise<Result<boolean, string>> {
    const shown = file.target.join("/");
    const parent = await nearestRealPath(dirname(host));
    if (parent !== realFolder && !parent.startsWith(realFolder + sep)) return err(`the folder of ${shown} is a link that leaves the download folder`);
    try {
        const facts = await lstat(host);
        const equal = facts.isFile() && facts.size === file.sizeBytes && (await computeSha256File(host)) === `sha256:${file.sha256}`;
        return equal ? ok(true) : err(`the download folder holds another file at ${shown}. A download never replaces a file: move that file, or remove it.`);
    } catch (cause) {
        if (isAbsent(cause)) return ok(false);
        throw cause;
    }
}

/** Move each file of a job to its target. A conflict of one file leaves each of them out. */
async function land(folder: string, files: readonly ArrivedFile[]): Promise<Result<void, string>> {
    const realFolder = await realpath(folder);
    const moves: { readonly from: string; readonly to: string }[] = [];
    for (const file of files) {
        const to = join(folder, ...file.target);
        const held = await targetHolds(realFolder, to, file);
        if (held.isErr()) return err(held.error);
        if (!held.value) moves.push({ from: file.temp, to });
    }
    for (const { from, to } of moves) {
        await mkdir(dirname(to), { recursive: true });
        await rename(from, to);
    }
    return ok(undefined);
}

export function createDownloadTool(deps: DownloadToolDeps): Tool<DownloadInput, DownloadOutput> {
    const { port } = deps.options;
    const network = deps.network ?? DEFAULT_NETWORK_OPTS;
    const now = deps.now ?? Date.now;
    const datasets = deps.datasets ?? CURATED_DATASETS;
    const knownHosts = [...KNOWN_DOWNLOAD_HOSTS, ...(deps.options.knownHosts ?? [])];
    const githubLimits = { ...DEFAULT_GITHUB_LIMITS, ...deps.options.githubLimits };
    const logger = (deps.logger ?? createNoopLogger()).named("download");
    const emitSession = bindSessionEmit(deps.provenance, logger);
    const waitingPlans = new Map<string, Plan>();

    const indexRootsOf = async (session: ViewSession): Promise<Result<string[], string>> =>
        (await resolveProjectViewOf(deps.resolveProjectView, session, undefined, logger))
            .map((view) => view.project.indexRoots.map((indexRoot) => indexRoot.indexRootId))
            .mapErr(() => "the files of the project cannot be read now");

    const inProject = async (session: ViewSession, requestKey: string): Promise<DownloadedItem | undefined> => {
        const indexRoots = await indexRootsOf(session);
        if (indexRoots.isErr()) return undefined;
        const held = unwrapOrThrow(await findDownload(deps.pool, indexRoots.value, requestKey, RESULT_MAX_PATHS));
        if (held === null) return undefined;
        const { indexRootId, requestPath, files, bytes } = held;
        const isFolder = held.paths[0] !== requestPath;
        return {
            source: requestKey,
            status: "reused",
            path: toIndexRootFilePath(indexRootId, requestPath),
            files,
            bytes,
            paths: isFolder ? held.paths.map((path) => toIndexRootFilePath(indexRootId, path)) : undefined,
        };
    };

    const urlJob = (checked: CheckedUrl, extract: boolean): Job => ({
        label: checked.key,
        requestKey: extract ? `extract:${checked.key}` : checked.key,
        run: async (ctx) => {
            const temp = join(ctx.partial, "file");
            // A request can take seconds before its first byte, thus the request has its own line.
            ctx.progress(`Requesting ${checked.name}`, true);
            const { allowance, signal } = ctx;
            const done = await transferFile({ url: checked.url, to: temp, allowance, network, signal, onBytes: transferProgress(ctx, checked.name) });
            if (done.isErr()) {
                if (done.error.missing !== undefined) ctx.progress(`${checked.name} is missing: reading its folder`, true);
                return err(await withFolderListing(done.error, network, signal));
            }
            const { sizeBytes, sha256, headers } = done.value;
            const named = visibleSegment(dispositionName(firstHeader(headers, "content-disposition")) ?? checked.name);
            const name = named === "" ? checked.name : named;
            const source: DownloadSource = { kind: "url", url: checked.key };
            const file: ArrivedFile = { temp, target: [...checked.folder, name], sizeBytes, sha256, source };
            if (!extract) return ok({ files: [file], notes: [] });
            const kind = archiveKindOf(name);
            if (kind === undefined) return ok({ files: [file], notes: ["the file is not a tar or zip archive"] });
            if (kind === "gzip") return ok({ files: [file], notes: ["a gzip file of one file stays compressed"] });
            ctx.progress(`Extracting ${name}`, true);
            return extractArchive({ host: temp, kind, sizeBytes }, [...checked.folder, withoutArchiveSuffix(name)], source, ctx);
        },
    });

    /** Transfer a list of files that lands together: one failed file fails the job. */
    const transferAll = async (
        files: readonly { readonly url: URL; readonly target: readonly string[]; readonly source: DownloadSource }[],
        ctx: JobContext,
    ): Promise<Result<ArrivedFile[], string>> => {
        const arrived: ArrivedFile[] = [];
        for (const [index, file] of files.entries()) {
            const label = file.target.at(-1) ?? "";
            const temp = join(ctx.partial, String(index));
            const placed: JobContext = { ...ctx, progress: (text, force) => ctx.progress(`${text}, file ${index + 1} of ${files.length}`, force) };
            const { allowance, signal } = ctx;
            const done = await transferFile({ url: file.url, to: temp, allowance, network, signal, onBytes: transferProgress(placed, label) });
            if (done.isErr()) return err(`${file.url.toString()}: ${await withFolderListing(done.error, network, signal)}`);
            arrived.push({ temp, target: file.target, sizeBytes: done.value.sizeBytes, sha256: done.value.sha256, source: file.source });
        }
        return ok(arrived);
    };

    const seriesJob = (accession: string, planned: SeriesListing | undefined): Job => ({
        label: accession,
        requestKey: `geo:${accession}`,
        run: async (ctx) => {
            const listed = planned === undefined ? await listSeries(accession, network, ctx.signal) : ok(planned);
            if (listed.isErr()) return err(listed.error);
            const listing = listed.value;
            const visible = listing.files.filter((file) => !file.name.startsWith("."));
            const skipped = [...listing.skipped, ...listing.files.filter((file) => file.name.startsWith(".")).map((file) => file.name)];
            const files = visible.map((file) => ({
                url: file.url,
                target: [accession, file.name],
                source: { kind: "geo", accession, url: file.url.toString() } satisfies DownloadSource,
            }));
            const arrived = await transferAll(files, ctx);
            return arrived.map((done) => ({
                folder: [accession],
                files: done,
                notes: skipped.map((name) => `the published file ${name} has a name that cannot be written`),
            }));
        },
    });

    const datasetJob = (dataset: CuratedDataset): Job => ({
        label: dataset.name,
        requestKey: `dataset:${dataset.name}@${dataset.version}`,
        notes: [`license: ${dataset.license}`, ...dataset.files.map((file) => `${file.path}: ${file.contents}`)],
        run: async (ctx) => {
            const files = dataset.files.map((file) => ({
                url: new URL(file.url),
                target: [dataset.name, ...file.path.split("/")],
                source: { kind: "dataset", name: dataset.name, version: dataset.version, url: file.url } satisfies DownloadSource,
            }));
            return (await transferAll(files, ctx)).map((done) => ({ folder: [dataset.name], files: done, notes: [] }));
        },
    });

    const repositoryJob = (selection: RepositorySelection): Job => {
        const { repository, commit, directory } = selection;
        const [owner = "", repo = ""] = repository.split("/");
        const base = [GITHUB_HOST, visibleSegment(owner), `${visibleSegment(repo)}@${commit}`];
        const isFile = selection.files.has(directory);
        const parent = (isFile ? directory.split("/").slice(0, -1) : directory.split("/")).map(visibleSegment).filter((segment) => segment !== "");
        return {
            label: `${repository}@${commit}${directory === "" ? "" : ` ${directory}`}`,
            requestKey: `repository:${GITHUB_HOST}/${repository}@${commit}/${directory}`,
            run: async (ctx) => {
                ctx.progress(`Copying ${repository}`, true);
                const refusal = ctx.allowance.refusal(0, selection.bytes);
                if (refusal !== undefined) return err(refusal);
                const copied = await copyRepository(selection, ctx.partial, deps.githubToken, githubLimits, network, ctx.signal);
                return copied.map(({ files, clashes }) => ({
                    folder: isFile ? undefined : [...base, ...parent],
                    files: files.map((file) => {
                        const below = pathInDirectory(file.path, directory) ?? file.path;
                        ctx.allowance.take(file.sizeBytes);
                        return {
                            temp: join(ctx.partial, ...file.path.split("/")),
                            target: [...base, ...parent, ...(isFile ? [visibleSegment(below)] : below.split("/"))],
                            sizeBytes: file.sizeBytes,
                            sha256: file.sha256,
                            source: { kind: "repository", host: GITHUB_HOST, repository, commit, path: file.path } satisfies DownloadSource,
                        };
                    }),
                    notes: [
                        ...countNote(selection.hidden, "hidden file was not written", "hidden files were not written"),
                        ...countNote(
                            clashes,
                            "file has the name of another file and was not written",
                            "files have the name of another file and were not written",
                        ),
                    ],
                }));
            },
        };
    };

    /** Resolve a source to its jobs, and to the question when it needs one. It writes nothing. */
    const planOf = async (source: SourceInput, session: ViewSession, invocationId: string, signal: AbortSignal): Promise<Result<Plan, string>> => {
        switch (source.kind) {
            case "urls": {
                const checked = checkUrls(source.urls);
                if (checked.isErr()) return err(checked.error);
                const { host, urls } = checked.value;
                const jobs = urls.map((url) => urlJob(url, source.extract === true));
                if (isKnownHost(host, knownHosts)) return ok({ jobs });
                return ok({
                    jobs,
                    ask: {
                        title: `Download from ${host} into the project`,
                        command: urls.map((url) => url.key).join("\n"),
                        detail: `An "always" answer lets each later download from ${host} run with no question, in each analysis.`,
                        grantKey: `download:${host}`,
                        grantScope: "user",
                    },
                });
            }
            case "geo": {
                const accession = parseSeriesAccession(source.accession);
                if (accession === undefined) return err(`"${source.accession}" is not a GEO Series. A Series is GSE and digits, for example GSE12345.`);
                if ((await inProject(session, `geo:${accession}`)) !== undefined) return ok({ jobs: [seriesJob(accession, undefined)] });
                const listing = await listSeries(accession, network, signal);
                if (listing.isErr()) return err(listing.error);
                const bytes = await seriesBytes(listing.value.files, network, signal);
                const jobs = [seriesJob(accession, listing.value)];
                if (bytes <= SERIES_ASK_BYTES) return ok({ jobs });
                return ok({
                    jobs,
                    ask: {
                        title: `Download ${accession}, ${formatBytes(bytes)}, into the project`,
                        command: `download ${accession}`,
                        detail: `${listing.value.files.length} files, ${formatBytes(bytes)}. The agent asks again for each large Series.`,
                        grantKey: `download:${accession}:${invocationId}`,
                    },
                });
            }
            case "github": {
                const selected = await selectRepository(source, deps.githubToken, githubLimits, network, signal);
                if (selected.isErr()) return err(selected.error);
                const { repository, commit, directory, files, bytes } = selected.value;
                return ok({
                    jobs: [repositoryJob(selected.value)],
                    ask: {
                        title: `Copy ${repository}${directory === "" ? "" : `/${directory}`} into the project`,
                        command: `copy ${GITHUB_HOST}/${repository}@${commit}${directory === "" ? "" : ` ${directory}`}`,
                        detail: `${files.size} files, ${formatBytes(bytes)}. An "always" answer lets each later copy of ${repository} run with no question, in each analysis.`,
                        grantKey: `download:${GITHUB_HOST}/${repository}`,
                        grantScope: "user",
                    },
                });
            }
            case "dataset": {
                const dataset = datasets.find((one) => one.name === source.name.trim().toLowerCase());
                if (dataset !== undefined) return ok({ jobs: [datasetJob(dataset)] });
                return err(unknownDatasetError(source.name, datasets));
            }
            default: {
                const exhaustive: never = source;
                throw new Error(`unhandled download source: ${JSON.stringify(exhaustive)}`);
            }
        }
    };

    /** Give the files of a job to the host, and record what an agent can read. */
    const publish = async (job: Job, arrived: Arrived, ctx: ToolContext): Promise<Result<DownloadedItem, string>> => {
        const files = arrived.files.map((file) => ({ ...file, path: file.target.join("/") }));
        const gate = await passGate(
            "ProjectDownloads.filesComplete",
            port.filesComplete(
                ctx.session,
                files.map(({ path, sizeBytes, sha256 }) => ({ path, sizeBytes, sha256 })),
            ),
        );
        if (gate.isErr()) return err(`the files are in the download folder, and the project did not take them: ${gate.error.reason}`);
        const placed: { readonly file: (typeof files)[number]; readonly indexRootId: string; readonly path: string }[] = [];
        const reasons = new Map<string, { count: number; first: string }>();
        let failed = 0;
        for (const [index, file] of files.entries()) {
            const place: CompletedPlace = gate.value[index] ?? { kind: "failed", reason: "the host gave no place for the file" };
            if (place.kind === "placed") {
                placed.push({ file, indexRootId: place.indexRootId, path: place.path });
                continue;
            }
            if (place.kind === "failed") failed += 1;
            const seen = reasons.get(place.reason);
            if (seen === undefined) reasons.set(place.reason, { count: 1, first: file.path });
            else seen.count += 1;
        }
        const unread = [...reasons].map(
            ([reason, { count, first }]) =>
                `no agent can read ${first}${count === 1 ? "" : ` and ${count - 1} more`}, which the download folder holds: ${reason}`,
        );
        const [head] = placed;
        if (head === undefined) return err(unread.join("; "));

        // The host keeps the path below the folder of the job, thus the rest of the place is the folder.
        const below = arrived.folder === undefined ? "" : `/${head.file.target.slice(arrived.folder.length).join("/")}`;
        const requestPath = head.path.slice(0, head.path.length - below.length);
        const { analysisId, threadId } = analysisScopeOf(ctx.session.scope);
        unwrapOrThrow(
            await writeDownloads(
                deps.pool,
                placed.map(({ file, indexRootId, path }) => ({
                    indexRootId,
                    path,
                    sha256: file.sha256,
                    requestKey: job.requestKey,
                    requestPath,
                    // A file that the host failed to publish has no row, and it counts, thus the next call tries it again.
                    requestFiles: placed.length + failed,
                    source: file.source,
                    analysisId,
                })),
            ),
        );
        const shown = placed.map(({ indexRootId, path }) => toIndexRootFilePath(indexRootId, path));
        const { runId, stepId } = ctx.session.runFrame ?? {};
        emitSession({
            type: "download",
            analysisId,
            threadId,
            step: runId === undefined || stepId === undefined ? undefined : { runId, stepId },
            invocationId: ctx.invocationId,
            files: placed.map(({ file }, index) => ({
                path: shown[index] ?? "",
                hash: `sha256:${file.sha256}`,
                size: file.sizeBytes,
                source: file.source,
            })),
        });
        return ok({
            source: job.label,
            status: "downloaded",
            path: toIndexRootFilePath(head.indexRootId, requestPath),
            files: placed.length,
            bytes: placed.reduce((sum, { file }) => sum + file.sizeBytes, 0),
            paths: arrived.folder === undefined ? undefined : shown.slice(0, RESULT_MAX_PATHS),
            notes: [...(job.notes ?? []), ...arrived.notes, ...unread],
        });
    };

    const runJob = async (job: Job, folder: string, allowance: ByteAllowance, ctx: ToolContext, progress: ReportProgress): Promise<DownloadedItem> => {
        const held = await inProject(ctx.session, job.requestKey);
        if (held !== undefined) return { ...held, source: job.label, notes: job.notes };
        const partial = join(folder, `${PARTIAL_PREFIX}${randomUUID()}`);
        try {
            await mkdir(partial);
            const failed = (error: string): DownloadedItem => ({ source: job.label, status: "failed", error });
            const arrived = await job.run({ partial, allowance, signal: ctx.signal, progress });
            if (arrived.isErr()) return failed(arrived.error);
            const landed = await land(folder, arrived.value.files);
            if (landed.isErr()) return failed(landed.error);
            return (await publish(job, arrived.value, ctx)).match((item) => item, failed);
        } catch (cause) {
            if (ctx.signal.aborted) throw cause;
            return { source: job.label, status: "failed", error: errorMessageOf(cause) ?? "the download failed" };
        } finally {
            await rm(partial, { recursive: true, force: true });
        }
    };

    return defineTool({
        id: DOWNLOAD_TOOL_ID,
        description:
            "Download files of the internet into the project: files by URL, a GEO Series, a GitHub repository or one directory of it at one commit, " +
            "or a curated reference dataset by its name. " +
            "Each downloaded file is a normal file of the project under /project/, and each analysis of the project can read it. The result gives the paths. " +
            "A source that the project has gives its existing paths, with no new transfer. " +
            "A host that is not a known public database asks the user first, and each repository asks too. " +
            "A URL that the server does not have gives the files of its folder, thus the next call can name the right file. " +
            "A failed file is a normal result: report it, and continue with the data that you have.",
        inputSchema,
        backgroundable: true,
        view: "none",
        describeCall: ({ source }) => {
            switch (source.kind) {
                case "urls":
                    return source.urls.length === 1 ? source.urls[0] : `${source.urls.length} files, first ${source.urls[0] ?? ""}`;
                case "geo":
                    return source.accession;
                case "github":
                    return describeRepository(source);
                case "dataset":
                    return source.name;
                default: {
                    const exhaustive: never = source;
                    throw new Error(`unhandled download source: ${JSON.stringify(exhaustive)}`);
                }
            }
        },
        approval: async ({ source }, ctx): Promise<AskRequest | undefined> => {
            const plan = await planOf(source, ctx.session, ctx.invocationId, AbortSignal.timeout(PLAN_TIMEOUT_MS));
            // A source that does not resolve downloads nothing, thus `execute` gives the reason with no question.
            if (plan.isErr() || plan.value.ask === undefined) return undefined;
            const held = await Promise.all(plan.value.jobs.map((job) => inProject(ctx.session, job.requestKey)));
            if (held.every((item) => item !== undefined)) return undefined;
            const [oldest] = waitingPlans.keys();
            if (oldest !== undefined && waitingPlans.size >= MAX_WAITING_PLANS) waitingPlans.delete(oldest);
            waitingPlans.set(ctx.invocationId, plan.value);
            return plan.value.ask;
        },
        execute: async ({ source }, ctx): Promise<Result<DownloadOutput, ToolError>> => {
            const approved = waitingPlans.get(ctx.invocationId);
            waitingPlans.delete(ctx.invocationId);
            const plan = approved === undefined ? await planOf(source, ctx.session, ctx.invocationId, ctx.signal) : ok(approved);
            if (plan.isErr()) return err({ error: plan.error, retryable: false });
            const gate = await passGate("ProjectDownloads.folderOf", port.folderOf(ctx.session));
            if (gate.isErr()) return err({ error: gate.error.reason, retryable: gate.error.kind === "failed" && gate.error.transient });
            const { hostPath, maxFileBytes, maxCallBytes } = gate.value;
            await removeOldPartials(hostPath, now());
            const allowance = new ByteAllowance(maxFileBytes, maxCallBytes);
            const report = progressReporter(ctx, now);
            const { jobs } = plan.value;
            const downloads: DownloadedItem[] = [];
            for (const [index, job] of jobs.entries()) {
                const position = jobs.length > 1 ? `, file ${index + 1} of ${jobs.length}` : "";
                const progress: ReportProgress = (text, force) => report(`${text}${position}`, force);
                downloads.push(await alone(`${hostPath}\0${job.requestKey}`, () => runJob(job, hostPath, allowance, ctx, progress)));
            }
            const [only] = downloads;
            // Each URL has its own result, and each other source is one download that fails as a whole.
            if (source.kind !== "urls" && only?.error !== undefined) return err({ error: only.error, retryable: false });
            return ok({ downloads });
        },
    });
}

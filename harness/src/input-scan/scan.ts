/**
 * The input scan — one deterministic pass over a staged input tree.
 *
 * One recursive listing gives the names and the sizes, and the sets come from the names. Then one
 * batch reads the first bytes of one file for each format of each set, and of a bounded count of
 * the files in no set. Thus the cost of the reads depends on the sets, and not on the files. A
 * prefix compared against a table is not a decode, thus no part of the scan needs a container.
 * Only an HDF5 container or a PDF reaches the sandbox, and only through the header readout
 * (`enrich.ts`).
 *
 * The scan is the SOLE enumeration pass: the profiler agent never issues a command per file to
 * discover structure.
 */

import type { AgentSession } from "../auth/types.js";
import { presentAt } from "../lib/present.js";
import { unwrapOrThrow } from "../lib/result.js";
import type { WorkspaceFilesystem } from "../workspace/filesystem.js";
import { MAX_LIST_PAGE } from "../workspace/host-files.js";
import type { ReadableFile } from "../workspace/read-access.js";

import { findDatasets, type FolderDataset } from "./datasets.js";
import { detectSets } from "./detect-sets.js";
import { MAGIC_PREFIX_BYTES, detectFormat, extensionChain } from "./formats.js";
import type { DetectedSets, MemberFile } from "./set-types.js";
import { observeShapes } from "./shapes.js";
import { basenameOf } from "./tokens.js";
import type { FormatCount, InputScan, InputScanManifest, ScannedFile } from "./types.js";

/**
 * Files listed before the scan reports truncation instead of completing. Past it the scan stops
 * and SAYS it stopped: a silently sampled manifest would describe a fraction of the tree while
 * reading as a description of all of it, which is the failure mode this capability exists to remove.
 */
export const MAX_SCANNED_FILES = 100_000;

/** Pages requested before the scan reports truncation on empty or sparse pages with an advancing cursor. */
export const MAX_SCANNED_PAGES = 200;

/** Formats of one set whose first bytes the scan reads. The members of a further format keep what their names say. */
const MAX_FORMATS_READ_PER_SET = 16;

export type ScanInputTreeArgs = {
    readonly session: AgentSession;
    readonly fs: WorkspaceFilesystem;
    /** Directory to scan, relative to the analysis root (e.g. `runs/r1/s1/output`). */
    readonly root: string;
    /** Walk ceiling; defaults to {@link MAX_SCANNED_FILES}. */
    readonly limit?: number;
    readonly signal?: AbortSignal;
};

export type ListedInput = { readonly path: string; readonly file: ReadableFile };

type KnownFile = Pick<ScannedFile, "path" | "size" | "dataset">;

/** A file or a dataset that is known from its stored row, and that the listing did not name. The version and the key are those of the row. */
export type UnlistedFile = KnownFile & { readonly version: string; readonly fileKey: string | null };

/** A tree as the host lists it, with the folders that are one dataset taken out of its files. */
export type TreeListing = {
    readonly files: readonly ListedInput[];
    readonly datasets: readonly FolderDataset<ListedInput>[];
    /** The walk stopped before its end, for example at its ceiling. */
    readonly truncated: boolean;
    /** Which ceiling stopped the walk when `truncated`. */
    readonly limitKind?: "files" | "pages";
    /** The host refused a page, thus the listing says nothing about the files that it does not hold. */
    readonly refused: boolean;
    /** The folders that can be a dataset, and whose metadata was not read. Their files are in `files`. */
    readonly unreadCandidates: readonly string[];
    /** What the listing did not reach. A listing of a tree with no items has none. */
    readonly unlisted: readonly UnlistedFile[];
};

/** Each file below the root, sorted by path, up to the ceiling. */
async function listInputs({
    session,
    fs,
    root,
    signal,
    limit = MAX_SCANNED_FILES,
}: ScanInputTreeArgs): Promise<Pick<TreeListing, "truncated" | "limitKind" | "refused"> & { readonly files: ListedInput[] }> {
    const files: ListedInput[] = [];
    let refused = false;
    let cursor: string | null = null;
    let pages = 0;
    do {
        signal?.throwIfAborted();
        pages += 1;
        const step = Math.min(MAX_LIST_PAGE, limit - files.length);
        const listed: Awaited<ReturnType<WorkspaceFilesystem["list"]>> = await fs.list({ session, path: root, recursive: true, cursor, limit: step });
        const listing = unwrapOrThrow(listed);
        if (listing.kind !== "ok") {
            refused = cursor !== null || listing.kind === "out_of_scope";
            break;
        }
        for (const entry of listing.entries) {
            if (entry.type === "file") files.push({ path: root === "" ? entry.name : `${root}/${entry.name}`, file: entry.file });
        }
        cursor = listing.nextCursor;
    } while (cursor !== null && files.length < limit && pages < MAX_SCANNED_PAGES);
    files.sort((a, b) => (a.path < b.path ? -1 : 1));
    const truncated = cursor !== null;
    const limitKind = truncated ? (files.length >= limit ? "files" : "pages") : undefined;
    return { files, truncated, limitKind, refused };
}

/** The files that one read speaks for. The first one that is not empty is read. */
function readGroups({ sets, leftoverMembers, readout }: DetectedSets): (readonly MemberFile[])[] {
    const ofSets = sets.flatMap(({ members }) => {
        const formats = new Map<string, MemberFile[]>();
        for (const member of members) {
            const named = member.format === "unknown" ? extensionChain(member.name).join(".") : member.format;
            const key = `${named} ${member.wrapper ?? ""}`;
            const held = formats.get(key);
            if (held === undefined) formats.set(key, [member]);
            else held.push(member);
        }
        return [...formats.values()].slice(0, MAX_FORMATS_READ_PER_SET);
    });
    const individual = new Set(readout.individual);
    return [...ofSets, ...leftoverMembers.filter(({ path }) => individual.has(path)).map((member) => [member])];
}

/** List a tree and find its datasets. */
export async function listTree(args: ScanInputTreeArgs): Promise<TreeListing> {
    const { files, truncated, limitKind, refused } = await listInputs(args);
    if (refused) return { files, datasets: [], truncated, limitKind, refused, unreadCandidates: [], unlisted: [] };
    const found = await findDatasets({ root: args.root, files }, async (wanted, length) => {
        const read = await args.fs.readAccess.firstBytes(
            args.session,
            wanted.map(({ file }) => file),
            length,
            (bytes) => bytes,
        );
        return read.map((outcome) => (outcome.kind === "ok" ? outcome.value : undefined));
    });
    return { files: found.files, datasets: found.datasets, truncated, limitKind, refused, unreadCandidates: found.unread, unlisted: [] };
}

/** The files and the datasets with their formats: from the bytes of the file that speaks for each group, else from the name. */
async function withFormats({ session, fs }: ScanInputTreeArgs, { files: listed, datasets, unlisted }: TreeListing): Promise<ScannedFile[]> {
    const known: KnownFile[] = [
        ...listed.map(({ path, file }) => ({ path, size: file.size })),
        ...datasets.map(({ kind, path, members }) => ({
            path,
            size: members.reduce((sum, { file }) => sum + file.size, 0),
            dataset: { kind, members: members.length },
        })),
        ...unlisted,
    ];
    const files = new Map(
        known.map((file): [string, ScannedFile] => {
            if (file.dataset !== undefined) return [file.path, { ...file, extensions: [], format: file.dataset.kind }];
            const extensions = extensionChain(basenameOf(file.path));
            return [file.path, { ...file, extensions, ...detectFormat({ extensions, prefix: null }) }];
        }),
    );
    const readable = new Map(listed.map(({ path, file }) => [path, file]));
    const reads = readGroups(detectSets([...files.values()])).flatMap((members) => {
        // A lookup by path pages through the whole folder, thus a group that the listing did not reach keeps the formats of its names.
        const read = members.find(({ path, size }) => size > 0 && readable.has(path) && files.get(path)?.dataset === undefined);
        const file = read === undefined ? undefined : readable.get(read.path);
        return read === undefined || file === undefined ? [] : [{ members, path: read.path, file }];
    });
    const detected = await fs.readAccess.firstBytes(
        session,
        reads.map(({ file }) => file),
        MAGIC_PREFIX_BYTES,
        (prefix, _file, index) => {
            const { path } = presentAt(reads, index, "a file that speaks for its group");
            return detectFormat({ extensions: files.get(path)?.extensions ?? [], prefix });
        },
    );
    for (const [index, { members }] of reads.entries()) {
        const outcome = presentAt(detected, index, "the format of a group");
        if (outcome.kind !== "ok") continue;
        const { format, wrapper } = outcome.value;
        for (const { path } of members) {
            const file = files.get(path);
            if (file !== undefined) files.set(path, { ...file, format, wrapper });
        }
    }
    return [...files.values()];
}

function formatCensus(files: readonly ScannedFile[]): FormatCount[] {
    const counts = new Map<string, number>();
    for (const file of files) counts.set(file.format, (counts.get(file.format) ?? 0) + 1);
    return [...counts.entries()].map(([format, count]) => ({ format, count })).sort((a, b) => b.count - a.count || a.format.localeCompare(b.format, "en"));
}

/** Assemble a manifest from an already-listed file set. Pure. */
export function buildManifest(
    root: string,
    files: readonly ScannedFile[],
    truncated: boolean,
    limit: number = MAX_SCANNED_FILES,
    limitKind: "files" | "pages" = "files",
): InputScan {
    const observed = observeShapes(files);
    const base: InputScanManifest = {
        root,
        fileCount: files.reduce((sum, { dataset }) => sum + (dataset?.members ?? 1), 0),
        totalBytes: files.reduce((sum, f) => sum + f.size, 0),
        truncated,
        shapesTruncated: observed.shapesTruncated,
        formats: formatCensus(files),
        shapes: observed.shapes,
        valueOverlaps: observed.valueOverlaps,
        unstructured: observed.unstructured,
    };
    const manifest: InputScanManifest = truncated ? { ...base, scanLimit: limitKind === "pages" ? MAX_SCANNED_PAGES : limit, scanLimitKind: limitKind } : base;
    return { files, manifest, positionValues: observed.positionValues };
}

/** Observe the shapes of a listed tree. No model, no container. */
export async function scanListing(args: ScanInputTreeArgs, listing: TreeListing): Promise<InputScan> {
    return buildManifest(args.root, await withFormats(args, listing), listing.truncated, args.limit ?? MAX_SCANNED_FILES, listing.limitKind ?? "files");
}

export async function scanInputTree(args: ScanInputTreeArgs): Promise<InputScan> {
    return scanListing(args, await listTree(args));
}

export function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    const units = ["KB", "MB", "GB", "TB"];
    let value = bytes / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${String(units[unit])}`;
}

/** The format of a file, or what a folder that is one dataset holds. */
export function contentOf({ dataset, format }: Pick<ScannedFile, "dataset" | "format">): string {
    return dataset === undefined ? format : `one ${dataset.kind} dataset of ${dataset.members} files`;
}

/**
 * Render a manifest for a briefing or a tool result.
 *
 * Bounded by construction — every list it draws from is already capped — so a tree of
 * three thousand files costs the same context as a tree of thirty. The wording states
 * observations only: it never calls a shape a kind, and it says outright that the
 * grouping decision is the reader's.
 */
export function renderInputScanManifest(manifest: InputScanManifest): string {
    const lines: string[] = [];
    lines.push(`Input scan of ${manifest.root} — ${manifest.fileCount} files, ${formatBytes(manifest.totalBytes)}.`);
    if (manifest.truncated) {
        const limitText =
            manifest.scanLimitKind === "pages"
                ? `${manifest.scanLimit ?? MAX_SCANNED_PAGES}-page ceiling`
                : `${manifest.scanLimit ?? MAX_SCANNED_FILES}-file ceiling`;
        lines.push(`INCOMPLETE: the walk stopped at its ${limitText}, so this describes part of the tree.`);
    }
    lines.push(`Formats: ${manifest.formats.map((f) => `${f.format} (${f.count})`).join(", ") || "none"}`);
    lines.push("");
    lines.push("These are OBSERVATIONS of filename structure, not a grouping of the dataset.");
    lines.push("A shape is a set of files whose names differ only at the marked positions; deciding");
    lines.push("what is one kind of data, and what the varying positions mean, is your judgement.");

    if (manifest.shapes.length > 0) {
        lines.push("");
        lines.push(`Shapes (${manifest.shapes.length}${manifest.shapesTruncated ? ", capped — the remainder is in the aggregate below" : ""}):`);
        for (const shape of manifest.shapes) {
            const location = shape.directory ? `${shape.directory}/` : "";
            const wrapper = shape.wrapper ? `, ${shape.wrapper}-compressed` : "";
            lines.push(`- ${shape.id}: ${shape.fileCount} files at ${location}${shape.pattern} (${shape.format}${wrapper}, ${formatBytes(shape.totalBytes)})`);
            for (const position of shape.variablePositions) {
                const prefix = position.prefix ? ` after "${position.prefix}"` : "";
                const shown = position.sampleValues.join(", ");
                const more = position.distinctValues > position.sampleValues.length ? ", …" : "";
                lines.push(`  - position <${position.index}>${prefix}: ${position.distinctValues} distinct values — ${shown}${more}`);
            }
            for (const pair of shape.cooccurrence) {
                const crossing = pair.observedPairs === pair.possiblePairs ? "fully crossed" : `partially crossed (${pair.possiblePairs} possible)`;
                lines.push(`  - positions <${pair.positions[0]}>×<${pair.positions[1]}>: ${pair.observedPairs} observed combinations, ${crossing}`);
            }
            if (shape.header) {
                const fields = Object.entries(shape.header.fields)
                    .map(([key, value]) => `${key}=${String(value)}`)
                    .join(", ");
                lines.push(`  - header (${shape.header.path}): ${fields || shape.header.unavailable || "no fields read"}`);
            } else {
                lines.push(`  - example: ${shape.examplePaths[0] ?? "—"}`);
            }
        }
    }

    if (manifest.valueOverlaps.length > 0) {
        lines.push("");
        lines.push("Value overlap between shapes (evidence, NOT an assertion that they share an axis):");
        for (const overlap of manifest.valueOverlaps) {
            const gaps: string[] = [];
            if (overlap.onlyInFirst > 0) gaps.push(`${overlap.onlyInFirst} only in ${overlap.shapes[0]} (${overlap.onlyInFirstSample.join(", ")})`);
            if (overlap.onlyInSecond > 0) gaps.push(`${overlap.onlyInSecond} only in ${overlap.shapes[1]} (${overlap.onlyInSecondSample.join(", ")})`);
            const gapText = gaps.length > 0 ? `; ${gaps.join("; ")}` : "; no gaps";
            lines.push(
                `- ${overlap.shapes[0]}<${overlap.positions[0]}> vs ${overlap.shapes[1]}<${overlap.positions[1]}>: ` +
                    `${overlap.sharedValues} shared values${gapText}`,
            );
        }
    }

    if (manifest.unstructured.count > 0) {
        lines.push("");
        lines.push(`Files sharing no name structure with any other (${manifest.unstructured.count}, ${formatBytes(manifest.unstructured.totalBytes)}):`);
        for (const entry of manifest.unstructured.sample) {
            lines.push(`- ${entry.path} (${contentOf(entry)}, ${formatBytes(entry.size)})`);
        }
        if (manifest.unstructured.count > manifest.unstructured.sample.length) {
            lines.push(`- … ${manifest.unstructured.count - manifest.unstructured.sample.length} more not listed`);
        }
    }

    return lines.join("\n");
}

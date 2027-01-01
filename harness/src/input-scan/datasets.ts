/**
 * The folders of a listing that are one dataset: a Zarr store, a 10x folder, and a DICOM series (project-items spec).
 *
 * The names give the candidates, and the first bytes of a few files of each candidate prove it. Thus the cost of the
 * reads grows with the candidates, and not with the files.
 */

import { isDcm, isSliceName, slicesOf } from "../contracts/dataset-slices.js";
import { decompressBounded } from "./readout.js";
import { basenameOf, dirnameOf } from "./tokens.js";

/** What decides which files below the folder of a dataset are its members. `anySliceName`: the slices are not only `.dcm` files. */
export type FolderShape = { readonly dataset: "zarr" | "10x" } | { readonly dataset: "dicom"; readonly anySliceName: boolean };

export type FolderDatasetKind = FolderShape["dataset"];

export type FolderDataset<F> = {
    readonly kind: FolderDatasetKind;
    readonly path: string;
    readonly members: readonly F[];
};

export type FoundDatasets<F> = {
    readonly datasets: readonly FolderDataset<F>[];
    /** Each file that is no member of a dataset, in the order of the listing. */
    readonly files: readonly F[];
    /** The folders of the candidates past {@link MAX_DATASET_PROBES}, and of those with a file that did not read. They stay files. */
    readonly unread: readonly string[];
};

/** Gives at most `length` first bytes of each file, in the order of the files, and `undefined` for a file that did not read. */
export type FirstBytesOf<F> = (files: readonly F[], length: number) => Promise<readonly (Buffer | undefined)[]>;

/** The slices of one folder whose series is read. */
export const MAX_DICOM_PROBES = 4;

/** The files that one listing reads for its candidates. */
export const MAX_DATASET_PROBES = 4000;

/** The metadata of a store with its attributes, and the header of a slice up to its series, are in it. */
const PROBE_BYTES = 64 * 1024;

/** The probes whose first bytes are in memory at one time. */
const PROBES_HELD = 256;

const ZARR_METADATA: ReadonlySet<string> = new Set(["zarr.json", ".zgroup", ".zarray"]);

/** Root metadata files that identify a Zarr store folder for the data reader, ordered by precedence. */
export const ZARR_ROOT_NAMES: readonly string[] = ["zarr.json", ".zgroup", ".zmetadata"];

/**
 * Orders the files of a Zarr store so its top-level root metadata file comes first, followed by the remaining files sorted by path.
 * Returns `undefined` when no top-level Zarr root marker (`zarr.json`, `.zgroup`, or `.zmetadata`) is present.
 */
export function zarrFilesOf<F extends { readonly path: string }>(files: readonly F[]): readonly [root: F, ...rest: F[]] | undefined {
    const byPath = new Map(files.map((file) => [file.path, file]));
    const rootName = ZARR_ROOT_NAMES.find((name) => byPath.has(name));
    const root = rootName === undefined ? undefined : byPath.get(rootName);
    if (root === undefined) return undefined;
    const rest = files.filter((file) => file !== root).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return [root, ...rest];
}

const TENX_ROLES: readonly ReadonlySet<string>[] = [
    new Set(["matrix.mtx", "matrix.mtx.gz"]),
    new Set(["barcodes.tsv", "barcodes.tsv.gz"]),
    new Set(["features.tsv", "features.tsv.gz", "genes.tsv", "genes.tsv.gz"]),
];

/** Each name that a file of a 10x matrix can have. */
export const TENX_NAMES: readonly string[] = TENX_ROLES.flatMap((names) => [...names]);

/** The files of a 10x matrix among the files of one folder: the matrix, the cells, and the features. A role with no file or with two gives `undefined`. */
export function tenxFilesOf<F extends { readonly path: string }>(files: readonly F[]): readonly [matrix: F, barcodes: F, features: F] | undefined {
    const [matrix, barcodes, features] = TENX_ROLES.map((names) => {
        const [found, ...others] = files.filter((file) => names.has(basenameOf(file.path)));
        return others.length === 0 ? found : undefined;
    });
    return matrix === undefined || barcodes === undefined || features === undefined ? undefined : [matrix, barcodes, features];
}

/** Whether a file is a member of a dataset, by its path below the folder of the dataset. */
export function isMemberOf(shape: FolderShape, below: string): boolean {
    switch (shape.dataset) {
        case "zarr":
            return true;
        case "10x":
            return TENX_ROLES.some((names) => names.has(below));
        case "dicom":
            return !below.includes("/") && (shape.anySliceName ? isSliceName(below) : isDcm(below));
        default: {
            const unhandled: never = shape;
            throw new Error(`unhandled kind of a dataset: ${JSON.stringify(unhandled)}`);
        }
    }
}

export function folderShapeOf({ kind, members }: Pick<FolderDataset<{ readonly path: string }>, "kind" | "members">): FolderShape {
    return kind === "dicom" ? { dataset: kind, anySliceName: !members.every(({ path }) => isDcm(path)) } : { dataset: kind };
}

/** The element (0020,000E), Series Instance UID, in little endian. */
const SERIES_TAG = Buffer.from([0x20, 0x00, 0x0e, 0x00]);
const MAX_UID_BYTES = 64;

type Candidate<F> = FolderDataset<F> & {
    readonly probes: readonly F[];
    readonly proves: (prefixes: readonly Buffer[]) => boolean | Promise<boolean>;
};

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- `JSON.parse` refuses a prefix that ends inside the document, and no builtin gives the tokens of JSON.
const JSON_TOKEN = /"(?:[^"\\]|\\.)*"?|[{}[\]:,]|[^\s"{}[\]:,]+/g;

/**
 * Whether the top level of the metadata names the format 2 or 3. The metadata of a large store does not end in the
 * prefix, thus no parser takes it. A value counts only with the character after it, because the prefix can cut it. A
 * string with no end is one token, or the scan starts again at each quote in it.
 */
function isZarrMetadata([prefix]: readonly Buffer[]): boolean {
    const tokens = (prefix?.toString("utf8") ?? "").match(JSON_TOKEN) ?? [];
    if (tokens[0] !== "{") return false;
    let depth = 0;
    for (const [at, token] of tokens.entries()) {
        if (token === "{" || token === "[") depth += 1;
        else if (token === "}" || token === "]") depth -= 1;
        else if (depth === 1 && token === '"zarr_format"' && (at === 1 || tokens[at - 1] === ",") && tokens[at + 1] === ":") {
            const [value, end] = tokens.slice(at + 2, at + 4);
            return (value === "2" || value === "3") && (end === "," || end === "}");
        }
    }
    return false;
}

async function isMatrixMarket([prefix]: readonly Buffer[]): Promise<boolean> {
    if (prefix === undefined) return false;
    const text = prefix[0] === 0x1f && prefix[1] === 0x8b ? (await decompressBounded(prefix, "gzip"))?.bytes : prefix;
    return text?.toString("latin1", 0, 14) === "%%MatrixMarket";
}

function seriesOf(prefix: Buffer): string | undefined {
    if (prefix.toString("latin1", 128, 132) !== "DICM") return undefined;
    const tag = prefix.indexOf(SERIES_TAG, 132);
    if (tag < 0 || tag + 8 > prefix.length) return undefined;
    const length = prefix.toString("latin1", tag + 4, tag + 6) === "UI" ? prefix.readUInt16LE(tag + 6) : prefix.readUInt32LE(tag + 4);
    const uid = prefix.subarray(tag + 8, tag + 8 + length);
    const series = length > 0 && length <= MAX_UID_BYTES && uid.length === length ? uid.toString("latin1").replaceAll("\0", "").trim() : "";
    return series === "" ? undefined : series;
}

function isOneSeries(prefixes: readonly Buffer[]): boolean {
    const [first, ...rest] = prefixes.map(seriesOf);
    return first !== undefined && rest.every((series) => series === first);
}

/** At most `count` items, spread over the list, with its first and its last one. */
function spread<T>(items: readonly T[], count: number): T[] {
    if (items.length <= count) return [...items];
    return Array.from({ length: count }, (_, i) => items[Math.round((i * (items.length - 1)) / (count - 1))]).filter((item) => item !== undefined);
}

/** The folders above a path, the nearest first. */
export function* foldersAbove(path: string): Generator<string> {
    for (let folder = dirnameOf(path); folder !== ""; folder = dirnameOf(folder)) yield folder;
}

/** The candidate for each folder below `root`. The root itself is none, because it has no path below itself. */
function candidatesOf<F extends { readonly path: string }>(root: string, files: readonly F[]): Candidate<F>[] {
    const folders = new Map<string, F[]>();
    for (const file of files) {
        const folder = dirnameOf(file.path);
        if (folder === root) continue;
        const held = folders.get(folder);
        if (held === undefined) folders.set(folder, [file]);
        else held.push(file);
    }

    const marked = new Set([...folders].filter(([, held]) => held.some((file) => ZARR_METADATA.has(basenameOf(file.path)))).map(([folder]) => folder));
    const outermost = [...marked].filter((folder) => ![...foldersAbove(folder)].some((above) => marked.has(above)));
    const stores = new Map(outermost.map((folder): [string, F[]] => [folder, []]));
    const inStore = new Set<F>();
    if (stores.size > 0) {
        for (const file of files) {
            for (const folder of foldersAbove(file.path)) {
                const store = stores.get(folder);
                if (store === undefined) continue;
                store.push(file);
                inStore.add(file);
                break;
            }
        }
    }

    const candidates: Candidate<F>[] = [...stores].map(([path, members]) => ({
        kind: "zarr",
        path,
        members,
        probes: members.filter((file) => dirnameOf(file.path) === path && ZARR_METADATA.has(basenameOf(file.path))).slice(0, 1),
        proves: isZarrMetadata,
    }));
    // Many folders hold names with no extension and no slice, thus their probes come after those of each other candidate.
    const last: Candidate<F>[] = [];
    for (const [path, held] of folders) {
        const rest = held.filter((file) => !inStore.has(file));
        const members = tenxFilesOf(rest);
        if (members !== undefined) {
            candidates.push({ kind: "10x", path, members, probes: members.slice(0, 1), proves: isMatrixMarket });
            continue;
        }
        const slices = slicesOf(rest);
        if (slices.length < 2) continue;
        const sorted = slices.sort((a, b) => (a.path < b.path ? -1 : 1));
        const series: Candidate<F> = { kind: "dicom", path, members: sorted, probes: spread(sorted, MAX_DICOM_PROBES), proves: isOneSeries };
        (sorted.every((file) => isDcm(file.path)) ? candidates : last).push(series);
    }
    return [...candidates, ...last];
}

/** The datasets of a listing. A candidate that its bytes do not prove stays files. */
export async function findDatasets<F extends { readonly path: string }>(
    listing: { readonly root: string; readonly files: readonly F[] },
    firstBytes: FirstBytesOf<F>,
): Promise<FoundDatasets<F>> {
    const all = candidatesOf(listing.root, listing.files);
    let probed = 0;
    const candidates = all.filter((candidate) => (probed += candidate.probes.length) <= MAX_DATASET_PROBES);
    const unread = all.slice(candidates.length).map(({ path }) => path);
    if (candidates.length === 0) return { datasets: [], files: listing.files, unread };
    const datasets: FolderDataset<F>[] = [];
    // A candidate has at most `MAX_DICOM_PROBES` probes.
    const perRead = PROBES_HELD / MAX_DICOM_PROBES;
    for (let from = 0; from < candidates.length; from += perRead) {
        const page = candidates.slice(from, from + perRead);
        const prefixes = await firstBytes(
            page.flatMap((candidate) => candidate.probes),
            PROBE_BYTES,
        );
        let start = 0;
        for (const { kind, path, members, probes, proves } of page) {
            const read = prefixes.slice(start, start + probes.length).filter((prefix) => prefix !== undefined);
            start += probes.length;
            if (read.length < probes.length) unread.push(path);
            else if (await proves(read)) datasets.push({ kind, path, members });
        }
    }
    const members = new Set(datasets.flatMap((dataset) => dataset.members));
    return { datasets, files: listing.files.filter((file) => !members.has(file)), unread };
}

/**
 * The processed files of a GEO Series on the HTTPS mirror of NCBI: the folders `soft/`, `matrix/`, and `suppl/`. The
 * raw reads of SRA are not in them.
 */

import { parseHTML } from "linkedom";
import { err, ok, type Result } from "neverthrow";
import PQueue from "p-queue";

import { htmlNestingDepth, MAX_HTML_NESTING } from "../lib/html-nesting.js";
import { isAllDigits } from "../lib/text.js";
import { declaredSize, isSafeSegment, readText, type NetworkOpts } from "./request.js";

const GEO_SERIES_BASE = "https://ftp.ncbi.nlm.nih.gov/geo/series";
const LISTING_MAX_BYTES = 4 * 1024 * 1024;
const SIZE_PROBE_WIDTH = 4;
/** The time for the sizes of a whole Series. A size that did not come counts as unknown, thus a slow server never holds the download. */
const SIZE_PROBE_BUDGET_MS = 15_000;

/** The accession of a Series in its canonical form, or `undefined` for another text. */
export function parseSeriesAccession(raw: string): string | undefined {
    const accession = raw.trim().toUpperCase();
    const digits = accession.slice("GSE".length);
    return accession.startsWith("GSE") && digits !== "" && isAllDigits(digits) ? accession : undefined;
}

/** The folder of a Series. GEO groups the Series by thousands: `GSE12345` is under `GSE12nnn`, and `GSE567` under `GSEnnn`. */
function seriesFolder(accession: string): string {
    const digits = accession.slice("GSE".length);
    return `${GEO_SERIES_BASE}/GSE${digits.slice(0, -3)}nnn/${accession}/`;
}

export type SeriesFile = { readonly name: string; readonly url: URL };

/** The files of a Series, and the published names that no file of a disk can have. */
export type SeriesListing = { readonly files: readonly SeriesFile[]; readonly skipped: readonly string[] };

/**
 * The files that one folder page links to. A link counts only when it resolves to one more segment of the same folder
 * on the same origin. The check is on the decoded name, because `%2e%2e%2f` becomes `../` only after the decode.
 */
export function folderFiles(html: string, folder: URL): SeriesListing {
    const files = new Map<string, SeriesFile>();
    const skipped = new Set<string>();
    const { document } = parseHTML(html);
    for (const anchor of document.querySelectorAll("a[href]")) {
        let url: URL;
        try {
            url = new URL(anchor.getAttribute("href") ?? "", folder);
        } catch {
            continue;
        }
        if (url.origin !== folder.origin || url.search !== "" || url.hash !== "" || !url.pathname.startsWith(folder.pathname)) continue;
        const segment = url.pathname.slice(folder.pathname.length);
        if (segment === "" || segment.includes("/")) continue;
        let name: string;
        try {
            name = decodeURIComponent(segment);
        } catch {
            skipped.add(segment);
            continue;
        }
        if (isSafeSegment(name)) files.set(name, { name, url });
        else skipped.add(name);
    }
    return { files: [...files.values()], skipped: [...skipped] };
}

/** The files of a Series, or the reason that the Series gives none. */
export async function listSeries(accession: string, network: NetworkOpts, signal: AbortSignal): Promise<Result<SeriesListing, string>> {
    const files = new Map<string, SeriesFile>();
    const skipped: string[] = [];
    for (const folder of ["soft/", "matrix/", "suppl/"]) {
        const url = new URL(folder, seriesFolder(accession));
        const page = await readText(url, LISTING_MAX_BYTES, network, signal);
        if (page.isErr()) {
            // NCBI answers 403 for a folder with no index, which is normal for a Series with no supplement.
            if (page.error.status === 404 || page.error.status === 403) continue;
            return err(`the folder ${url.toString()} did not answer: ${page.error.reason}`);
        }
        if (!page.value.whole) return err(`the folder ${url.toString()} lists more files than one call can read`);
        if (htmlNestingDepth(page.value.text) > MAX_HTML_NESTING)
            return err(`the folder ${url.toString()} nests its HTML deeper than ${MAX_HTML_NESTING} elements`);
        const listed = folderFiles(page.value.text, url);
        for (const file of listed.files) files.set(file.name, file);
        skipped.push(...listed.skipped);
    }
    if (files.size === 0) return err(`${accession} publishes no processed file. Make sure that the accession is right.`);
    return ok({ files: [...files.values()], skipped });
}

/** The bytes that the server declares for the files of a Series. A file with no known size counts as 0. */
export async function seriesBytes(files: readonly SeriesFile[], network: NetworkOpts, signal: AbortSignal): Promise<number> {
    const budget = AbortSignal.timeout(SIZE_PROBE_BUDGET_MS);
    const queue = new PQueue({ concurrency: SIZE_PROBE_WIDTH });
    const sizes = await Promise.all(
        files.map((file) =>
            queue.add(async () => {
                if (budget.aborted) return undefined;
                return declaredSize(file.url, network, AbortSignal.any([signal, budget])).catch((cause: unknown) => {
                    if (signal.aborted) throw cause;
                    return undefined;
                });
            }),
        ),
    );
    return sizes.reduce((sum: number, size) => sum + (size ?? 0), 0);
}

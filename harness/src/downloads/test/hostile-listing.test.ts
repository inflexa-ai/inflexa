import { Readable } from "node:stream";
import { describe, expect, it } from "bun:test";

import { listSeries } from "../geo.js";
import { withFolderListing, type NetworkOpts } from "../request.js";

const HOSTILE = `<html><body><a href="counts.tsv">counts.tsv</a>${"<div>".repeat(50_000)}${"</p>".repeat(50_000)}</body></html>`;

function serving(html: string): NetworkOpts {
    return {
        resolveHost: () => Promise.resolve([{ address: "93.184.216.34", family: 4 }]),
        request: () => Promise.resolve({ status: 200, headers: { "content-type": "text/html" }, body: Readable.from([Buffer.from(html)]) }),
        pause: () => Promise.resolve(),
    };
}

describe("a folder page that nests its elements to hold the parser", () => {
    it("leaves the reason of a failed download as it is", async () => {
        const failure = { reason: "the server answered 404", status: 404, missing: new URL("https://files.example.org/data/count.tsv") };
        const started = performance.now();

        expect(await withFolderListing(failure, serving(HOSTILE), new AbortController().signal)).toBe("the server answered 404");
        expect(performance.now() - started).toBeLessThan(500);
    });

    it("fails the list of a GEO Series, and names the folder", async () => {
        const started = performance.now();

        const listed = await listSeries("GSE12345", serving(HOSTILE), new AbortController().signal);

        expect(listed._unsafeUnwrapErr()).toBe(
            "the folder https://ftp.ncbi.nlm.nih.gov/geo/series/GSE12nnn/GSE12345/soft/ nests its HTML deeper than 512 elements",
        );
        expect(performance.now() - started).toBeLessThan(500);
    });

    it("lists the files of a normal page", async () => {
        const page = `<html><body><a href="counts.tsv">counts.tsv</a></body></html>`;
        const failure = { reason: "the server answered 404", status: 404, missing: new URL("https://files.example.org/data/count.tsv") };

        expect(await withFolderListing(failure, serving(page), new AbortController().signal)).toBe(
            "the server answered 404. The folder https://files.example.org/data/ holds: counts.tsv",
        );
    });
});

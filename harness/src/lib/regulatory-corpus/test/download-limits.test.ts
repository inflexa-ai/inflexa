import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { downloadDocument } from "../download-document.js";
import { fetchAndExtractFdaDoc } from "../fetch-fda-guidance.js";
import { fetchAndExtractIchDoc } from "../fetch-ich.js";

const MIB = 1024 * 1024;
const PDF_LIMIT = 20 * MIB;
const PAGE_LIMIT = 5 * MIB;

let server: ReturnType<typeof Bun.serve>;

function url(path: string): string {
    return new URL(path, server.url).href;
}

const requested: string[] = [];

/** A body that gives one part and never ends. */
function endless(): ReadableStream {
    return new ReadableStream({
        start: (controller) => {
            controller.enqueue(new Uint8Array(1024));
        },
    });
}

/** `/<kind>/<n>` gives n bytes. The other paths name what the server does. */
beforeAll(() => {
    server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (request) => {
            const { pathname } = new URL(request.url);
            requested.push(pathname);
            const [, kind, size] = pathname.split("/");
            if (kind === "missing") return new Response(endless(), { status: 404, statusText: "Not Found" });
            if (kind === "stops") return new Response(endless(), { headers: { "Content-Type": "application/pdf" } });
            if (kind === "silent") return new Promise<Response>(() => undefined);
            if (kind === "moved") return Response.redirect(url("/target"), 302);
            const body = new Uint8Array(Number.parseInt(size ?? "", 10)).fill(0x20);
            if (kind === "gzip") return new Response(Bun.gzipSync(body), { headers: { "Content-Type": "text/html", "Content-Encoding": "gzip" } });
            const types: Record<string, string> = { pdf: "application/pdf", generic: "application/octet-stream" };
            return new Response(body, { headers: { "Content-Type": types[kind ?? ""] ?? "text/html" } });
        },
    });
});

afterAll(async () => {
    await server.stop(true);
});

describe("the download of a corpus document", () => {
    it("refuses an ICH guideline past the limit of a PDF", async () => {
        const doc_url = url(`/pdf/${PDF_LIMIT + 1}`);

        await expect(fetchAndExtractIchDoc({ doc_id: "i", doc_title: "I", doc_url, code: "S9", series: "S" })).rejects.toThrow(
            `fetch ${doc_url}: the document is larger than ${PDF_LIMIT} bytes`,
        );
    });

    it("refuses an FDA page past the limit of a page", async () => {
        const doc_url = url(`/html/${PAGE_LIMIT + 1}`);

        await expect(fetchAndExtractFdaDoc({ doc_id: "f", doc_title: "F", doc_url, center: "CDER" })).rejects.toThrow(
            `fetch ${doc_url}: the document is larger than ${PAGE_LIMIT} bytes`,
        );
    });

    it("counts the bytes of a compressed page after the decode", async () => {
        const doc_url = url(`/gzip/${PAGE_LIMIT + 1}`);

        await expect(downloadDocument(doc_url)).rejects.toThrow(`fetch ${doc_url}: the document is larger than ${PAGE_LIMIT} bytes`);
    });

    it.each([
        ["/pdf/", "", PDF_LIMIT],
        ["/generic/", "/guideline.pdf", PDF_LIMIT],
        ["/html/", "", PAGE_LIMIT],
    ])("reads a body of exactly the limit from %s<n>%s", async (before, after, limit) => {
        const { body, isPdf } = await downloadDocument(url(`${before}${limit}${after}`));

        expect(body.byteLength).toBe(limit);
        expect(isPdf).toBe(limit === PDF_LIMIT);
    });

    it.each(["/silent", "/stops"])("ends for a server that gives no more answer: %s", async (path) => {
        const failure: unknown = await downloadDocument(url(path), 200).catch((cause: unknown) => cause);

        expect(failure).toBeInstanceOf(DOMException);
        expect(failure).toHaveProperty("name", "TimeoutError");
    });

    it("names the status of a refused download", async () => {
        await expect(downloadDocument(url("/missing"))).rejects.toThrow(`fetch ${url("/missing")}: 404 Not Found`);
    });

    it("obeys no redirect", async () => {
        await expect(downloadDocument(url("/moved"))).rejects.toThrow();
        expect(requested).toContain("/moved");
        expect(requested).not.toContain("/target");
    });
});

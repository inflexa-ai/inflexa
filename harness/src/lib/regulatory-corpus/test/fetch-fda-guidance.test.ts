import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { fetchAndExtractFdaDoc, type FdaDoc } from "../fetch-fda-guidance.js";

const pages = new Map<string, string>();
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        fetch: (request) => new Response(pages.get(new URL(request.url).pathname), { headers: { "Content-Type": "text/html; charset=utf-8" } }),
    });
});

afterAll(async () => {
    await server.stop(true);
});

function extract(html: string): Promise<FdaDoc> {
    pages.set("/page", html);
    return fetchAndExtractFdaDoc({
        doc_id: "d1",
        doc_title: "A guidance",
        doc_url: new URL("/page", server.url).href,
        center: "CDER",
        metadata: { year: "2018" },
    });
}

describe("the text of an FDA page", () => {
    it("is the text of its main element, with no navigation and no footer", async () => {
        const doc = await extract(`<!DOCTYPE html>
<html lang="en"><head><title>Guidance | FDA</title><script>var a = "<main>";</script></head>
<body><nav>Skip to main content</nav>
<main id="main"><h1>Bioanalytical   Method&nbsp;Validation</h1>
<p>Accept 85&ndash;115% &amp; &lt;20% CV<p>Use 5&nbsp;&micro;g
<table><tr><td>LLOQ<td>1 ng</table></main>
<footer>Contact FDA</footer></body></html>`);

        expect(doc).toEqual({
            doc_id: "d1",
            doc_title: "A guidance",
            doc_url: new URL("/page", server.url).href,
            text: "Bioanalytical Method\u00a0Validation\nAccept 85–115% & <20% CVUse 5\u00a0µg\nLLOQ1 ng",
            metadata: { center: "CDER", year: "2018", category: undefined },
        });
    });

    it("is the text of the body when the page has no main element", async () => {
        expect((await extract("<html><head><title>T</title></head><body><p>One</p>\n<p>Two</p></body></html>")).text).toBe("One\nTwo");
    });

    it("comes in a short time for a tag with very many attributes", async () => {
        const attributes = Array.from({ length: 50_000 }, (_, i) => `a${i}=1`).join(" ");
        const started = performance.now();

        expect((await extract(`<html><body><p ${attributes}>x</p></body></html>`)).text).toBe("x");
        expect(performance.now() - started).toBeLessThan(3_000);
    });
});

describe("an FDA page with no text to trust", () => {
    it.each([
        ["nested elements", "<div>".repeat(200_000)],
        ["nested elements with stray end tags", "<div>".repeat(100_000) + "</p>".repeat(100_000)],
        ["nested main elements", "<main>x".repeat(100_000)],
        ["tags with a slash at the end, and stray end tags", "<div/>".repeat(100_000) + "</p>".repeat(100_000)],
        ["table heads and feet, and stray end tags", "<thead><tfoot>".repeat(50_000) + "</z>".repeat(100_000)],
    ])("fails fast for %s", async (_name, body) => {
        const started = performance.now();

        await expect(extract(`<html><body>${body}</body></html>`)).rejects.toThrow("the HTML nests deeper than 512 elements");
        expect(performance.now() - started).toBeLessThan(3_000);
    });

    it("accepts 512 levels and refuses 513", async () => {
        const nested = (levels: number): string => `<html><body>${"<div>".repeat(levels - 2)}deep</body></html>`;

        expect((await extract(nested(512))).text).toBe("deep");
        await expect(extract(nested(513))).rejects.toThrow("the HTML nests deeper than 512 elements");
    });

    it("fails for an answer with no body element", async () => {
        await expect(extract("Service unavailable")).rejects.toThrow("the HTML has no body");
    });
});

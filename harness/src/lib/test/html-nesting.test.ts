import { describe, expect, it } from "bun:test";
import { dirname } from "node:path";

import { htmlNestingDepth, MAX_HTML_NESTING } from "../html-nesting.js";

const DEEP = "<div>".repeat(40_000);

describe("the nesting of an HTML document", () => {
    it.each([
        ["elements in noscript", `<noscript>${DEEP}</noscript>`],
        ["elements in iframe", `<iframe>${DEEP}</iframe>`],
        ["elements in noembed", `<noembed>${DEEP}</noembed>`],
        ["tags with a slash at the end", "<div/>".repeat(40_000)],
        ["table heads", "<thead>".repeat(40_000)],
        ["table heads and feet", "<thead><tfoot>".repeat(20_000)],
        ["a quote in an attribute with no quotes", `<a b=x"y>${DEEP}`],
        ["a comment that ends at once", `<!-->${DEEP}`],
    ])("stops one level past the bound for %s", (_name, body) => {
        expect(htmlNestingDepth(`<html><body>${body}`)).toBe(MAX_HTML_NESTING + 1);
    });

    it.each([
        ["a long list with no end tags", "<ul>" + "<li>item".repeat(5_000), 4],
        ["a long table with no end tags", "<table>" + "<tr><td>cell".repeat(5_000), 5],
        ["empty elements of SVG", "<svg>" + "<path/>".repeat(5_000), 4],
        ["markup in a script", `<script>${DEEP}</script>`, 3],
    ])("stays small for %s", (_name, body, depth) => {
        expect(htmlNestingDepth(`<html><body>${body}`)).toBe(depth);
    });

    it("comes from the parser that linkedom uses", () => {
        const ofLinkedom = Bun.resolveSync("htmlparser2", dirname(Bun.resolveSync("linkedom", import.meta.dir)));

        expect(Bun.resolveSync("htmlparser2", import.meta.dir)).toBe(ofLinkedom);
    });
});

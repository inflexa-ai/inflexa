/**
 * The validity gate of the rendered page.
 *
 * The markup types carry a permissive index signature. Thus an intrinsic element accepts an unknown
 * attribute in silence, and a misspelled attribute compiles clean. The type system cannot close this hole.
 *
 * This gate closes the hole at test time. `html-validate` validates the whole page as HTML, and
 * `csstree-validator` validates each inline style property and value. Both run offline, with no network
 * and no browser.
 *
 * A rule that fails on a deliberate design property of the page turns off here, with its reason beside it.
 * A rule never turns off to hide a real defect.
 */

import { describe, expect, it } from "bun:test";
import { HtmlValidate } from "html-validate";
import { createRequire } from "node:module";

import type { ReportView } from "../../contracts/report-view.js";
import { parseUnknownRecord } from "../../lib/unknown-containers.js";
import { buildReportView } from "../build-view.js";
import { createReportFiles } from "../export-files.js";
import { FIXTURE_DOCUMENT, FIXTURE_VALUES, readFixtureFigure } from "../fixture.js";
import { PAGE_CSS } from "../page-css.js";
import { FILE_TABLE_ROW_LIMIT } from "../report-text.js";
import { optionList, optionOf } from "./options.js";

/**
 * The validator of the `csstree-validator` package, read through the module resolver. The package ships
 * no type declarations, the `.gitignore` keeps a hand-written declaration file under `src` out of the
 * repository, and an ambient `declare module` in a module file is an augmentation, which an untyped
 * module refuses. The module rides as unknown, and the gate names the member that it calls before the
 * call.
 */
const moduleResolver = createRequire(import.meta.url);
const loaded: unknown = moduleResolver("csstree-validator");
const validateCssRaw: unknown = parseUnknownRecord(loaded)?.validate;

/** One `csstree-validator` finding. It names the property at fault, the class of the fault, and the message. */
type CssFinding = { name: string; message: string; property?: string };

/** The one signature that the gate uses, read through the finding shape that the validator gives. */
const validateCss = (css: string, filename?: string): CssFinding[] => {
    if (typeof validateCssRaw !== "function") throw new Error("the css validator module holds no validate function");
    const findings = optionList(Reflect.apply(validateCssRaw, undefined, [css, filename]));
    return findings.map((item) => {
        const record = optionOf(item);
        const name = record.name;
        const message = record.message;
        if (typeof name !== "string" || typeof message !== "string") throw new Error("the css validator gave a finding without a name and a message");
        const property = record.property;
        const finding: CssFinding = { name, message };
        if (typeof property === "string") finding.property = property;
        return finding;
    });
};

/**
 * The HTML validator with the recommended preset. Two rules turn off, because the page rejects each one on
 * a deliberate design property. The rest of the preset stays on, thus the gate still catches a real defect
 * such as an unknown attribute or a style attribute that a view emits.
 */
const htmlValidate = new HtmlValidate({
    extends: ["html-validate:recommended"],
    rules: {
        // The renderer prints `<!doctype html>` in lowercase on purpose. A pinned render test asserts this
        // exact form, and the lowercase form is valid HTML5.
        "doctype-style": "off",
        // The markup runtime prints each void element in the self-closed form, for example `<meta/>` and
        // `<img/>`. The trailing slash is inert in HTML5, thus the compact form is a runtime property.
        "void-style": "off",
        // The author gives the title of a report, and no rule of the page cuts it.
        "long-title": "off",
    },
});

/** Each finding of one validation, as the rule, the element, and the message. A failure reads as its own cause. */
async function htmlFindings(html: string): Promise<string[]> {
    const report = await htmlValidate.validateString(html);
    return report.results.flatMap((result) => result.messages.map((message) => `${message.ruleId} at ${message.selector ?? "?"}: ${message.message}`));
}

const HOSTILE = '</style></title><script>alert(1)</script><img src=x onerror="alert(2)">';

const files = createReportFiles();

async function pageOf(view: ReportView): Promise<string> {
    return (await files.html(view))._unsafeUnwrap();
}

/** The view of one section that holds one block of each kind that prints a text of the author or of a table. */
async function hostileView(): Promise<ReportView> {
    const binding = { kind: "artifact-table", run: "r1", path: `${HOSTILE}.csv`, hash: "sha256:aa", columnLabels: { gene: HOSTILE } } as const;
    const view = await buildReportView({
        document: {
            title: HOSTILE,
            sections: [
                {
                    kind: "section",
                    id: "s1",
                    title: HOSTILE,
                    blocks: [
                        { kind: "claim", id: "c", content: { prose: HOSTILE }, bindings: [binding] },
                        { kind: "text", id: "x", content: { prose: "List", list: { ordered: false, items: [HOSTILE] } } },
                        { kind: "table", id: "t", title: HOSTILE, caption: HOSTILE, binding },
                        { kind: "chart", id: "b", title: HOSTILE, binding, chartType: "bar", encoding: { x: "gene", y: "n" } },
                        { kind: "citation", id: "p", note: HOSTILE, binding: { kind: "citation", idKind: "pmid", id: "1", raw: HOSTILE } },
                    ],
                },
            ],
        },
        values: {
            t: { type: "table", rows: Array.from({ length: FILE_TABLE_ROW_LIMIT + 5 }, (_, n) => ({ gene: n === 0 ? HOSTILE : `g${String(n)}`, n })) },
            b: { type: "table", rows: [{ gene: HOSTILE, n: 5 }] },
        },
        citationRecords: { "pmid:1": { citation: HOSTILE, description: HOSTILE } },
        readFigure: readFixtureFigure,
    });
    return view._unsafeUnwrap();
}

describe("the HTML file of a report", () => {
    it("is valid HTML with each block kind, and it holds no script and no address that a browser loads", async () => {
        const view = (await buildReportView({ document: FIXTURE_DOCUMENT, values: FIXTURE_VALUES, readFigure: readFixtureFigure }))._unsafeUnwrap();
        const html = await pageOf(view);
        expect(await htmlFindings(html)).toEqual([]);
        expect(html).not.toContain("<script");
        // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the start of each address that a tag or a style rule loads
        const loaded = [...html.matchAll(/(?:src="|url\(")([^"]{0,16})/g)].map((match) => match[1]);
        expect(loaded.length).toBeGreaterThan(2);
        expect(loaded.filter((source) => !source?.startsWith("data:"))).toEqual([]);
        expect(html).toContain('content="default-src &#39;none&#39;;');
    });

    it("passes the CSS property-syntax validation", () => {
        expect(validateCss(PAGE_CSS).map((finding) => `${finding.property ?? "?"}: ${finding.message}`)).toEqual([]);
    });

    it("prints a hostile text of the author, of a table, and of a paper as text", async () => {
        const html = await pageOf(await hostileView());
        expect(html).not.toContain("<script");
        expect(html).not.toContain("<img src=x");
        expect(await htmlFindings(html)).toEqual([]);
        // The title, the band heading, the prose, the list item, and the cells each print it.
        expect(html.split("&lt;script&gt;alert(1)&lt;/script&gt;").length).toBeGreaterThan(10);
    });

    it("prints a bounded count of rows, and states the count of the artifact", async () => {
        const html = await pageOf(await hostileView());
        expect(html.split("<tr>").length - 2).toBe(FILE_TABLE_ROW_LIMIT);
        expect(html).toContain("1,000 of 1,005 rows");
    });
});

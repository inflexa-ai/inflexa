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

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HtmlValidate } from "html-validate";
import { createRequire } from "node:module";
import { compileFunction } from "node:vm";
import * as echarts from "echarts";
import { parseHTML } from "linkedom";

import type { Reference } from "../../contracts/report-reference.js";
import type { ReportView } from "../../contracts/report-view.js";
import { parseUnknownRecord } from "../../lib/unknown-containers.js";
import { buildReportView } from "../build-view.js";
import { pageBundle } from "../../../scripts/bundle-page.js";
import { resolveReportAssetFromInstallation } from "../asset-lookup.js";
import { CHART_RUNTIME_ASSET, PAGE_SCRIPT_ASSET } from "../assets.js";
import { registerChartParts } from "../chart-draw.js";
import { watchZoom, zoomToolbox } from "../chart-zoom.js";
import { ECHARTS_THEME_NAME, LIGHT_CHART_STYLE } from "../design.js";
import { createReportFiles, type ReportFiles } from "../export-files.js";
import { chartDataOf } from "../page-tooltip.js";
import { FIXTURE_DOCUMENT, FIXTURE_VALUES, readFixtureFigure } from "../fixture.js";
import { PAGE_CSS } from "../page-css.js";
import { FILE_TABLE_ROW_LIMIT, sourceEntry } from "../report-text.js";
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

/** The files over the page script of this source tree, because `dist/` can hold an older one. */
let files: ReportFiles;
let pageScript: string;
const chartRuntime = readFileSync(resolveReportAssetFromInstallation(CHART_RUNTIME_ASSET.specifier), "utf8");

const scriptDir = mkdtempSync(join(tmpdir(), "report-page-"));
afterAll(() => rmSync(scriptDir, { recursive: true }));
beforeAll(async () => {
    pageScript = await pageBundle();
    const path = join(scriptDir, PAGE_SCRIPT_ASSET.file);
    writeFileSync(path, pageScript);
    files = createReportFiles((specifier) => (specifier === PAGE_SCRIPT_ASSET.specifier ? path : resolveReportAssetFromInstallation(specifier)));
});

/** The attributes and the text of each script element of a page, as a parser of HTML reads them. */
function scriptsOf(html: string): Array<{ type: string | null; text: string }> {
    return [...parseHTML(html).document.querySelectorAll("script")].map((script) => ({ type: script.getAttribute("type"), text: script.textContent }));
}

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

/** A chart, an image, and a chart with no caption, over a derived table, a file of a step, and a paper. */
async function figuresView(): Promise<ReportView> {
    const binding = { kind: "artifact-table", path: "report-sessions/t/top.csv", hash: "sha256:aa" } as const;
    const scheme = { kind: "artifact-file", path: "runs/r1/T1S2/figures/scheme.svg", hash: "sha256:cc" } as const;
    const chart = { kind: "chart", binding, chartType: "bar", encoding: { x: "gene", y: "n" } } as const;
    const table = { type: "table", rows: [{ gene: "TP53", n: 5 }] } as const;
    const view = await buildReportView({
        document: {
            title: "Figures",
            sections: [
                { kind: "section", id: "s1", title: "One", blocks: [{ ...chart, id: "a", title: "Bars", caption: "Counts." }] },
                {
                    kind: "section",
                    id: "s2",
                    title: "Two",
                    blocks: [
                        { kind: "section", id: "s3", title: "Three", blocks: [{ kind: "figure", id: "b", caption: "The scheme.", binding: scheme }] },
                        { ...chart, id: "c" },
                        { kind: "citation", id: "p", binding: { kind: "citation", idKind: "pmid", id: "1", raw: "Doe" } },
                    ],
                },
            ],
        },
        values: { a: { ...table, rows: [...table.rows] }, b: { type: "file", path: scheme.path }, c: { ...table, rows: [...table.rows] } },
        citationRecords: { "pmid:1": { citation: "Doe et al. 2020", description: "A trial." } },
        stepNames: { r1: { T1S2: "Pathway analysis" } },
        derivations: [
            {
                outputPath: binding.path,
                script: "return 1",
                scriptName: "Top 20 genes by padj",
                scriptHash: "sha256:ee",
                sources: [{ path: "runs/r1/T1S1/output/de.csv", hash: "sha256:bb" }],
            },
        ],
        readFigure: () => Promise.resolve({ outcome: "read", mediaType: "image/svg+xml", bytes: Buffer.from("<svg/>") }),
    });
    return view._unsafeUnwrap();
}

describe("the HTML file of a report", () => {
    it("is valid HTML with each block kind, and it holds only its own scripts and no address that a browser loads", async () => {
        const view = (await buildReportView({ document: FIXTURE_DOCUMENT, values: FIXTURE_VALUES, readFigure: readFixtureFigure }))._unsafeUnwrap();
        const html = await pageOf(view);
        expect(await htmlFindings(html)).toEqual([]);
        expect(scriptsOf(html).filter(({ type }) => type === null)).toEqual([
            { type: null, text: chartRuntime },
            { type: null, text: pageScript },
        ]);
        // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the start of each address that a tag or a style rule loads
        const loaded = [...html.replace(chartRuntime, "").matchAll(/(?:src="|url\(")([^"]{0,16})/g)].map((match) => match[1]);
        expect(loaded.length).toBeGreaterThan(2);
        expect(loaded.filter((source) => !source?.startsWith("data:"))).toEqual([]);
    });

    it("permits its own scripts by their hash, and no other script, no evaluation, and no connection", async () => {
        const html = await pageOf(await hostileView());
        const policy = parseHTML(html).document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content");
        const hashes = [chartRuntime, pageScript].map((script) => `'sha256-${createHash("sha256").update(script).digest("base64")}'`);
        expect(policy).toBe(
            `default-src 'none'; script-src ${hashes.join(" ")}; img-src data:; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'`,
        );
    });

    it("holds scripts that no text inside them closes or hides", () => {
        for (const script of [chartRuntime, pageScript]) {
            expect(script.toLowerCase()).not.toContain("</script");
            expect(script).not.toContain("<!--");
            // A parser of HTML changes a carriage return, and the hash then fits no more.
            expect(script).not.toContain("\r");
        }
    });

    it("holds no chart runtime when the report has no chart", async () => {
        const view = await hostileView();
        const [section] = view.document.sections;
        if (section === undefined) throw new Error("the view holds no section");
        const blocks = section.blocks.filter(({ kind }) => kind !== "chart");
        const values = Object.fromEntries(Object.entries(view.values).filter(([, value]) => value.type !== "chart"));
        const html = await pageOf({ ...view, document: { ...view.document, sections: [{ ...section, blocks }] }, values });
        expect(scriptsOf(html)).toEqual([{ type: null, text: pageScript }]);
    });

    it("passes the CSS property-syntax validation", () => {
        expect(validateCss(PAGE_CSS).map((finding) => `${finding.property ?? "?"}: ${finding.message}`)).toEqual([]);
    });

    it("prints a hostile text of the author, of a table, and of a paper as text", async () => {
        const html = await pageOf(await hostileView());
        const [data, ...own] = scriptsOf(html);
        expect(own).toHaveLength(2);
        expect(data?.type).toBe("application/json");
        expect(data?.text).not.toContain("<");
        // The data block still gives the text of the table to the chart.
        expect(data?.text).toContain("\\u003cscript>alert(1)");
        expect(html).not.toContain("<img src=x");
        expect(await htmlFindings(html)).toEqual([]);
        // The title, the band heading, the prose, the list item, and the cells each print it.
        expect(html.split("&lt;script&gt;alert(1)&lt;/script&gt;").length).toBeGreaterThan(10);
    });

    it("numbers the charts and the images in one sequence, and puts the reference numbers behind each caption", async () => {
        const view = await figuresView();
        const { document } = parseHTML(await pageOf(view));
        expect([...document.querySelectorAll("figcaption")].map(({ textContent }) => textContent)).toEqual([
            "Figure 1. Counts.[1]",
            "Figure 2. The scheme.[2]",
            "Figure 3.[1]",
        ]);
        expect(document.querySelectorAll("a[download], .report-footer").length).toBe(0);
    });

    it("gives each source one line, and its chain inside it", async () => {
        const view = await figuresView();
        const { document } = parseHTML(await pageOf(view));
        const [table, image, paper] = [...document.querySelectorAll("details")].map((entry) => ({
            line: entry.querySelector("summary")?.textContent,
            chain: [...entry.querySelectorAll(".report-chain div")].map((row) => [...row.children].map(({ textContent }) => textContent)),
        }));
        expect(table).toEqual({
            line: "[1] top.csv",
            chain: [
                ["input", "runs/r1/T1S1/output/de.csv · bb"],
                ["script", "Top 20 genes by padj · ee"],
                ["output", "report-sessions/t/top.csv · aa"],
            ],
        });
        expect(image).toEqual({ line: "[2] scheme.svg — Pathway analysis · T1S2", chain: [["output", "runs/r1/T1S2/figures/scheme.svg · cc"]] });
        expect(paper).toEqual({
            line: "[3] Doe et al. 2020 · PMID 1",
            chain: [
                ["paper", "https://pubmed.ncbi.nlm.nih.gov/1/"],
                ["about", "A trial."],
            ],
        });
    });

    it("gives the address of a paper with a DOI and of a preprint, and the hash of each input of a computed value", () => {
        const input = { kind: "artifact-value", run: "r1", path: "runs/r1/s1/a.csv", hash: "sha256:ab", locator: { column: "n", row: 0 } } as const;
        const chainOf = (reference: Reference): unknown => sourceEntry({ reference }, {}).chain;
        expect(chainOf({ kind: "citation", idKind: "doi", id: "10.1038/s41586-020-2922-4", raw: "x" })).toEqual([
            { part: "paper", value: "https://doi.org/10.1038/s41586-020-2922-4", url: "https://doi.org/10.1038/s41586-020-2922-4" },
        ]);
        expect(chainOf({ kind: "citation", idKind: "arxiv", id: "2101.00001", raw: "x" })).toEqual([
            { part: "paper", value: "https://arxiv.org/abs/2101.00001", url: "https://arxiv.org/abs/2101.00001" },
        ]);
        const row = { part: "input", value: "runs/r1/s1/a.csv · column n, row 0 · ab" };
        expect(chainOf({ kind: "derivation", op: "ratio", inputs: [input, input] })).toEqual([row, row]);
    });

    it("keeps the anchor of a section apart from the anchor of a source", async () => {
        const view = await figuresView();
        const [first, ...rest] = view.document.sections;
        if (first === undefined) throw new Error("the view holds no section");
        const { document } = parseHTML(await pageOf({ ...view, document: { ...view.document, sections: [{ ...first, id: "ref-1" }, ...rest] } }));
        const target = (link: Element | null): string | undefined => document.getElementById(link?.getAttribute("href")?.slice(1) ?? "")?.localName;
        expect(target(document.querySelector(".report-marker a"))).toBe("details");
        expect(target(document.querySelector(".report-nav a"))).toBe("section");
    });

    it("prints a bounded count of rows, and states the count of the artifact", async () => {
        const html = await pageOf(await hostileView());
        expect(html.split("<tr>").length - 2).toBe(FILE_TABLE_ROW_LIMIT);
        expect(html).toContain("1,000 of 1,005 rows");
    });
});

type Drawn = { option: Record<string, unknown>; live: Element };

/** Run the page script over the parsed page. `init` stands for the canvas of a browser, which the test has not. */
async function openPage(html: string, init: (live: Element) => unknown): Promise<Document> {
    const { document, Element, HTMLElement } = parseHTML(html);
    Object.assign(document, { fonts: { load: () => Promise.resolve([]) } });
    const runtime = { init, registerTheme: () => undefined, registerCustomSeries: () => undefined };
    class SizeObserver {
        observe(): void {}
        disconnect(): void {}
    }
    /** Each card stands in the window. */
    class WindowObserver {
        constructor(private readonly tell: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void) {}
        observe(target: Element): void {
            this.tell([{ target, isIntersecting: true }]);
        }
        unobserve(): void {}
    }
    const matchMedia = (): unknown => ({ matches: false, addEventListener: () => undefined });
    const globals = {
        document,
        Element,
        HTMLDetailsElement: HTMLElement,
        matchMedia,
        echarts: runtime,
        ResizeObserver: SizeObserver,
        IntersectionObserver: WindowObserver,
        console: { error: () => undefined },
    };
    compileFunction(pageScript, Object.keys(globals)).call(undefined, ...Object.values(globals));
    // The charts draw after the font loaded.
    await Bun.sleep(0);
    return document;
}

async function openLive(html: string): Promise<{ document: Document; drawn: Drawn[] }> {
    const drawn: Drawn[] = [];
    const document = await openPage(html, (live) => ({
        setOption: (option: Record<string, unknown>) => drawn.push({ option, live }),
        on: () => undefined,
        dispose: () => undefined,
    }));
    return { document, drawn };
}

async function pageOfTable(rows: Array<Record<string, string | number>>): Promise<string> {
    const binding = { kind: "artifact-table", run: "r1", path: "t.csv", hash: "sha256:aa" } as const;
    const view = await buildReportView({
        document: { title: "T", sections: [{ kind: "section", id: "s", title: "S", blocks: [{ kind: "table", id: "t", title: "T", binding }] }] },
        values: { t: { type: "table", rows } },
        readFigure: readFixtureFigure,
    });
    return pageOf(view._unsafeUnwrap());
}

describe("the live page", () => {
    it("draws each chart from the option of the view beside its picture", async () => {
        const view = await hostileView();
        const { document, drawn } = await openLive(await pageOf(view));
        expect(drawn).toHaveLength(1);
        const chart = view.values.b;
        if (chart?.type !== "chart") throw new Error("the view holds no chart");
        expect(drawn[0]?.option.series).toEqual(chart.option.series);
        expect(drawn[0]?.option.tooltip).toMatchObject({ trigger: "item" });
        expect(drawn[0]?.option.toolbox).toBeUndefined();
        const card = document.querySelector(".report-chart");
        expect(card?.classList.contains("report-chart-drawn")).toBe(true);
        expect(card?.querySelector("img")).not.toBeNull();
    });

    it("keeps the picture of a chart that does not draw, and still sorts the tables", async () => {
        const view = await hostileView();
        const [section] = view.document.sections;
        const block = section?.blocks.find(({ kind }) => kind === "chart");
        const value = view.values.b;
        if (section === undefined || block === undefined || value === undefined) throw new Error("the view holds no chart");
        const sections = [{ ...section, blocks: [...section.blocks, { ...block, id: "b2" }] }];
        let draws = 0;
        const document = await openPage(await pageOf({ ...view, document: { ...view.document, sections }, values: { ...view.values, b2: value } }), () => {
            draws += 1;
            if (draws === 1) throw new Error("no canvas");
            return { setOption: () => undefined, on: () => undefined, dispose: () => undefined };
        });
        const [card, neighbor] = document.querySelectorAll(".report-chart");
        expect(neighbor?.classList.contains("report-chart-drawn")).toBe(true);
        expect(card?.classList.contains("report-chart-drawn")).toBe(false);
        expect(card?.querySelector(".report-chart-live")).toBeNull();
        expect(card?.querySelector("img")).not.toBeNull();
        expect(document.querySelectorAll("th button").length).toBeGreaterThan(0);
    });

    it("sorts a column by its raw number, puts an empty cell last, and gives the first order back", async () => {
        const html = await pageOfTable([
            { gene: "chr10", p: 0.0312345678 },
            { gene: "chr2", p: " " },
            { gene: "chr1", p: "2.0000001e-10" },
            { gene: "chr3", p: "2.0000002e-10" },
            { gene: "chr0", p: "0" },
            { gene: "chrX", p: 0.03 },
            { gene: "chrY", p: "Infinity" },
        ]);
        const { document } = await openLive(html);
        const genes = (): string[] => [...document.querySelectorAll("tbody tr")].map((row) => row.querySelector("td")?.textContent ?? "");
        const [geneHeader, pHeader] = document.querySelectorAll("th");
        const click = (header: Element | undefined): void => void header?.querySelector("button")?.dispatchEvent(new (parseHTML("").Event)("click"));

        click(pHeader);
        expect(genes()).toEqual(["chr0", "chr1", "chr3", "chrX", "chr10", "chr2", "chrY"]);
        expect(pHeader?.getAttribute("aria-sort")).toBe("ascending");
        click(pHeader);
        expect(genes()).toEqual(["chr10", "chrX", "chr3", "chr1", "chr0", "chr2", "chrY"]);
        click(pHeader);
        expect(genes()).toEqual(["chr10", "chr2", "chr1", "chr3", "chr0", "chrX", "chrY"]);
        expect(pHeader?.getAttribute("aria-sort")).toBeNull();
        click(geneHeader);
        expect(genes()).toEqual(["chr0", "chr1", "chr2", "chr3", "chr10", "chrX", "chrY"]);
    });
});

describe("the zoom of a chart", () => {
    it("shows the positions of a genome axis while a zoom narrows it, and the chromosome names at the full range", () => {
        registerChartParts(echarts);
        const chart = echarts.init(null, ECHARTS_THEME_NAME, { renderer: "svg", ssr: true, width: 900, height: 400 });
        const drawn = {
            xAxis: { type: "value", min: 0, max: 100, axisLabel: { show: false }, genome: { names: "chromosomes", starts: [[0, "chr1"]] } },
            yAxis: { type: "value" },
            series: [
                {
                    type: "scatter",
                    name: "p",
                    data: [
                        [1, 1],
                        [90, 2],
                    ],
                },
                { type: "scatter", name: "chromosomes", data: [[50, 0]], label: { show: true } },
            ],
        };
        const option = { ...drawn, toolbox: zoomToolbox(drawn, LIGHT_CHART_STYLE) };
        chart.setOption(option);
        watchZoom(chart, option);
        const shown = (): unknown[] => {
            const drawn = optionOf(chart.getOption());
            const label = optionOf(optionOf(optionList(drawn.xAxis)[0]).axisLabel);
            return [label.show, label.showMinLabel ?? null, optionOf(optionOf(optionList(drawn.series)[1]).label).show];
        };
        const zoom = (startValue: number, endValue: number): void =>
            chart.dispatchAction({ type: "dataZoom", batch: [{ dataZoomIndex: 0, startValue, endValue }] });
        try {
            expect(shown()).toEqual([false, null, true]);
            zoom(20, 40);
            expect(shown()).toEqual([true, false, false]);
            zoom(0, 100);
            expect(shown()).toEqual([false, null, true]);
        } finally {
            chart.dispose();
        }
    });
});

describe("the data of a chart", () => {
    it("keeps only the line breaks of a tooltip template as markup, at each level of the option", () => {
        const formatter = "{b}<br/><img src=x>{c}";
        const text = JSON.stringify({
            option: { tooltip: { formatter }, series: [{ tooltip: { formatter }, label: { formatter } }] },
            heightPx: 1,
            zoom: false,
        });
        const safe = { formatter: "{b}<br/>&lt;img src=x&gt;{c}" };
        expect(chartDataOf(text).option).toEqual({ tooltip: safe, series: [{ tooltip: safe, label: { formatter } }] });
    });
});

describe("the tooltip of a chart of lines", () => {
    it("gives the last step of each curve at the place, reads numbers that are texts, and omits a curve that the legend hides", async () => {
        const option = {
            xAxis: { type: "value", name: "Days" },
            yAxis: { type: "value" },
            series: [
                {
                    type: "line",
                    name: "A",
                    step: "end",
                    data: [
                        ["0", "1"],
                        ["4", "0.5"],
                        ["8", "0.25"],
                    ],
                },
                {
                    type: "line",
                    name: "B",
                    step: "end",
                    data: [
                        [0, 1],
                        [2, 0.9],
                    ],
                },
                {
                    type: "line",
                    name: "C",
                    data: [
                        [8, 3],
                        [0, 1],
                    ],
                },
                { type: "line", name: "band", silent: true, data: [[0, 7]] },
            ],
        };
        const view = await hostileView();
        const value = view.values.b;
        if (value?.type !== "chart") throw new Error("the view holds no chart");
        let hide: (event: unknown) => void = () => undefined;
        let formatter: unknown;
        await openPage(await pageOf({ ...view, values: { ...view.values, b: { ...value, option } } }), () => ({
            setOption: (drawn: unknown) => (formatter = optionOf(optionOf(drawn).tooltip).formatter),
            getVisual: () => "#000000",
            on: (_: string, handler: (event: unknown) => void) => (hide = handler),
            dispose: () => undefined,
        }));
        const at = (axisValue: number): unknown[] => {
            if (typeof formatter !== "function") throw new Error("the tooltip has no formatter");
            const lines: unknown = Reflect.apply(formatter, undefined, [[{ axisIndex: 0, axisValue }]]);
            return Array.isArray(lines) ? lines.map((line: Element) => line.textContent) : [];
        };
        expect(at(2)).toEqual(["Days: 2", "A: 1", "B: 0.9", "C: 1"]);
        // B has no value after its last point.
        expect(at(4)).toEqual(["Days: 4", "A: 0.5", "C: 1"]);
        expect(at(8)).toEqual(["Days: 8", "A: 0.25", "C: 3"]);
        hide({ selected: { A: false, B: true } });
        expect(at(2)).toEqual(["Days: 2", "B: 0.9", "C: 1"]);
    });
});

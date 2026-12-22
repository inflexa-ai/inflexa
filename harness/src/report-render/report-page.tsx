/** @jsxImportSource hono/jsx */
/**
 * The HTML file of a report: one page with no request, from the report view alone.
 *
 * The runtime escapes each interpolated string, thus a hostile text of a report reaches the page as text. The picture of
 * a chart and a figure are images with a data URL, and a browser runs no script of an SVG inside an image. The policy of
 * the page permits the scripts of the harness by their hash, and it refuses each other script and each request.
 */

import { createHash } from "node:crypto";

import { raw } from "hono/html";
import type { Child, FC } from "hono/jsx";

import type { Block, ChartBlock, CitationBlock, FigureBlock, MetricBlock, SectionBlock, TableBlock, TextList } from "../contracts/report-blocks.js";
import type { ReportView, ReportViewSource, ReportViewValue } from "../contracts/report-view.js";
import { citationRecordOf } from "../report-model/reference-resolver.js";
import { takesZoom } from "./chart-zoom.js";
import { PAGE_CSS } from "./page-css.js";
import { CHART_DATA_CLASS, CHART_IMAGE_CLASS, NUMBER_CLASS, TABLE_ROWS_CLASS, type ChartData } from "./page-data.js";
import { finiteValue } from "./number-format.js";
import { citationKeyOf } from "./references.js";
import { cellText, FILE_TABLE_ROW_LIMIT, groupedBlocks, hashHead, referenceText, splitParagraphs, tableStatus } from "./report-text.js";

const BRAND_HREF = "https://inflexa.ai/";
const PUBMED_BASE = "https://pubmed.ncbi.nlm.nih.gov/";

/** The drawn picture of one chart, as the source of an image, and its box in CSS pixels. */
export type ChartImage = { readonly src: string; readonly widthPx: number; readonly heightPx: number };

export type PageParts = {
    /** The image of each chart, keyed by the block id. */
    readonly charts: ReadonlyMap<string, ChartImage>;
    /** The `@font-face` rules, with the font bytes inside them. */
    readonly fontFaces: string;
    /** The text of each script of the page, in the order that they run. */
    readonly scripts: readonly string[];
};

/** A chart draws its tooltip with inline styles, thus the styles stay open. A script needs its hash. */
function pagePolicy(scripts: readonly string[]): string {
    const hashes = scripts.map((script) => `'sha256-${createHash("sha256").update(script).digest("base64")}'`);
    return [
        "default-src 'none'",
        `script-src ${hashes.join(" ")}`,
        "img-src data:",
        "style-src 'unsafe-inline'",
        "font-src data:",
        "base-uri 'none'",
        "form-action 'none'",
    ].join("; ");
}

/** The JSON of a value for a data block. With no `<`, no text of the value closes the element. */
function dataBlock(value: ChartData): string {
    return JSON.stringify(value).replaceAll("<", "\\u003c");
}

type Page = PageParts & { readonly view: ReportView };

const Markers: FC<{ page: Page; id: string }> = ({ page, id }) => (
    <>
        {(Object.hasOwn(page.view.markers, id) ? (page.view.markers[id] ?? []) : []).map((n) => (
            <span class="report-marker">
                <a href={`#ref-${n}`}>{`[${n}]`}</a>
            </span>
        ))}
    </>
);

const Caption: FC<{ text: string | undefined }> = ({ text }) => (text === undefined ? <></> : <p class="report-caption">{text}</p>);

const List: FC<{ list: TextList }> = ({ list }) => {
    const items = list.items.map((item) => <li class="report-list-item">{item}</li>);
    return list.ordered ? <ol class="report-list">{items}</ol> : <ul class="report-list">{items}</ul>;
};

/** The paragraphs of a prose, with `tail` at the end of the last one. */
const Prose: FC<{ prose: string; tail?: Child }> = ({ prose, tail }) => {
    const paragraphs = splitParagraphs(prose);
    if (paragraphs.length === 0) return tail === undefined ? <></> : <p class="report-prose">{tail}</p>;
    return (
        <>
            {paragraphs.map((paragraph, index) => (
                <p class="report-prose">
                    {paragraph}
                    {index === paragraphs.length - 1 ? tail : null}
                </p>
            ))}
        </>
    );
};

/** The value of a block. The build gives each block its value, thus an absence is a fault of the caller. */
function valueOf<T extends ReportViewValue["type"]>(page: Page, id: string, type: T): Extract<ReportViewValue, { type: T }> {
    const value = Object.hasOwn(page.view.values, id) ? page.view.values[id] : undefined;
    if (value === undefined || !isOfType(value, type)) throw new Error(`the report view holds no ${type} value for the block ${id}`);
    return value;
}

function isOfType<T extends ReportViewValue["type"]>(value: ReportViewValue, type: T): value is Extract<ReportViewValue, { type: T }> {
    return value.type === type;
}

const Metric: FC<{ page: Page; block: MetricBlock }> = ({ page, block }) => {
    const value = valueOf(page, block.id, "metric");
    return (
        <div class="stat-card corner-accents">
            <div class="stat-card-value" title={value.full}>
                {value.text}
            </div>
            <div class="stat-card-label">
                {block.label}
                <Markers page={page} id={block.id} />
            </div>
        </div>
    );
};

const Table: FC<{ page: Page; block: TableBlock }> = ({ page, block }) => {
    const table = valueOf(page, block.id, "table");
    const align = table.columns.map((column) => (column.filter === "number" ? NUMBER_CLASS : undefined));
    return (
        <div class="report-table">
            <div class="report-table-title">
                {block.title}
                <Markers page={page} id={block.id} />
            </div>
            <div class="corner-accents">
                <div class="report-table-scroll">
                    <table class={TABLE_ROWS_CLASS}>
                        <thead>
                            <tr>
                                {table.columns.map((column, index) => (
                                    <th class={align[index]} title={column.label === column.name ? undefined : column.name}>
                                        {column.label}
                                    </th>
                                ))}
                            </tr>
                        </thead>
                        <tbody>
                            {table.rows.slice(0, FILE_TABLE_ROW_LIMIT).map((row) => (
                                <tr>
                                    {table.columns.map((column, index) => {
                                        const cell = row[index];
                                        const text = cellText(cell, column);
                                        const key = column.filter === "number" ? String(finiteValue(cell ?? undefined) ?? "") : text;
                                        const sortKey = key === text ? undefined : key;
                                        return (
                                            <td class={align[index]} data-value={sortKey}>
                                                {text}
                                            </td>
                                        );
                                    })}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
                <div class="report-table-footer">
                    <span class="report-table-status">{tableStatus(block, table)}</span>
                </div>
            </div>
            <Caption text={block.caption} />
        </div>
    );
};

const Chart: FC<{ page: Page; block: ChartBlock }> = ({ page, block }) => {
    const image = page.charts.get(block.id);
    const { option, heightPx, widthPx } = valueOf(page, block.id, "chart");
    if (image === undefined) throw new Error(`the page holds no image for the chart ${block.id}`);
    return (
        <div class="report-chart">
            <div class="report-chart-title">
                {block.title}
                <Markers page={page} id={block.id} />
            </div>
            <div class="report-chart-card corner-accents">
                <img class={CHART_IMAGE_CLASS} src={image.src} width={image.widthPx} height={image.heightPx} alt={block.title ?? block.caption ?? "Chart"} />
                <script type="application/json" class={CHART_DATA_CLASS}>
                    {raw(dataBlock({ option, heightPx, widthPx, zoom: takesZoom(block.chartType) }))}
                </script>
            </div>
            <Caption text={block.caption} />
        </div>
    );
};

const Figure: FC<{ page: Page; block: FigureBlock }> = ({ page, block }) => (
    <figure class="report-figure corner-accents">
        <img class="report-figure-image" src={valueOf(page, block.id, "figure").src} alt={block.caption ?? ""} />
        <figcaption class="report-caption">
            {block.caption}
            <Markers page={page} id={block.id} />
        </figcaption>
    </figure>
);

const Citation: FC<{ page: Page; block: CitationBlock }> = ({ page, block }) => {
    const { binding } = block;
    const key = citationKeyOf(binding);
    const record = citationRecordOf(page.view.citations, key);
    return (
        <div class="report-citation corner-accents">
            <Markers page={page} id={block.id} />{" "}
            {record === undefined ? null : binding.idKind === "pmid" ? (
                <a class="report-citation-source" href={`${PUBMED_BASE}${encodeURIComponent(binding.id)}/`}>
                    {record.citation}
                </a>
            ) : (
                <span class="report-citation-source">{record.citation}</span>
            )}{" "}
            {block.note === undefined ? null : <span class="report-citation-note">{block.note}</span>} <span class="report-citation-key">{key}</span>
        </div>
    );
};

const Section: FC<{ page: Page; section: SectionBlock; depth: number }> = ({ page, section, depth }) => {
    const level = Math.min(depth + 2, 4);
    const Heading = level === 2 ? "h2" : level === 3 ? "h3" : "h4";
    return (
        <section id={section.id} class="report-section">
            <Heading class={`report-heading report-heading-${level}`}>{section.title}</Heading>
            {groupedBlocks(section.blocks).map((group) => {
                const blocks = group.map((block) => <BlockPart page={page} block={block} depth={depth + 1} />);
                return group.length > 1 ? <div class="report-metric-grid">{blocks}</div> : blocks;
            })}
        </section>
    );
};

const BlockPart: FC<{ page: Page; block: Block; depth: number }> = ({ page, block, depth }) => {
    switch (block.kind) {
        case "section":
            return <Section page={page} section={block} depth={depth} />;
        case "text":
            return (
                <>
                    <Prose prose={block.content.prose} />
                    {block.content.list === undefined ? null : <List list={block.content.list} />}
                </>
            );
        case "claim":
            return <Prose prose={block.content.prose} tail={<Markers page={page} id={block.id} />} />;
        case "metric":
            return <Metric page={page} block={block} />;
        case "table":
            return <Table page={page} block={block} />;
        case "chart":
            return <Chart page={page} block={block} />;
        case "figure":
            return <Figure page={page} block={block} />;
        case "citation":
            return <Citation page={page} block={block} />;
    }
};

/** One full-bleed band. The surface alternates with the index. */
const Band: FC<{ index: number; children?: Child }> = ({ index, children }) => (
    <section class={`report-band ${index % 2 === 0 ? "report-band-white texture-dots" : "report-band-slate texture-grid"} texture-noise`}>
        <div class="report-container">
            <div class="report-content">{children}</div>
        </div>
    </section>
);

const Navigation: FC<{ sections: readonly SectionBlock[] }> = ({ sections }) => (
    <aside id="report-sidebar" class="report-nav" aria-label="Report navigation">
        <div class="report-nav-brand">
            <a class="report-nav-brand-name" href={BRAND_HREF}>
                inflexa
            </a>
        </div>
        <nav class="report-nav-list" aria-label="Report sections">
            {sections.map((section, index) => (
                <a href={`#${section.id}`} class="report-nav-link">
                    <span class="report-nav-index">{index + 1}</span>
                    <span class="report-nav-label">{section.title}</span>
                </a>
            ))}
        </nav>
    </aside>
);

const Source: FC<{ source: ReportViewSource; n: number; view: ReportView }> = ({ source, n, view }) => {
    const { kind, paths, paper } = referenceText(source.reference, view.citations);
    const { derivation } = source;
    return (
        <li id={`ref-${n}`} class="report-ref-item">
            <span class="report-ref-kind">{kind}</span>
            {paths.map(({ path, detail }, index) => (
                <>
                    {index > 0 ? " and " : " "}
                    <code class="report-ref-path">{path}</code>
                    {detail === undefined ? null : <span class="report-ref-detail"> {detail}</span>}
                </>
            ))}
            {paper === undefined ? null : (
                <>
                    {" "}
                    {paper.citation === undefined ? null : <span class="report-cite-source">{paper.citation} </span>}
                    <span class="report-ref-detail">{paper.key}</span>
                    {paper.description === undefined ? null : <div class="report-cite-description">{paper.description}</div>}
                </>
            )}
            {derivation === undefined ? null : (
                <div class="report-ref-chain">
                    <span class="report-ref-kind">Derived from</span>
                    {derivation.sources.map(({ path, hash }, index) => (
                        <>
                            {index > 0 ? " and " : " "}
                            <code class="report-ref-path">{path}</code> <code class="report-ref-hash">{hashHead(hash)}</code>
                        </>
                    ))}{" "}
                    <span class="report-ref-detail">by script</span> <code class="report-ref-hash">{hashHead(derivation.scriptHash)}</code>
                </div>
            )}
        </li>
    );
};

export function renderReportPage(view: ReportView, parts: PageParts): string {
    const { title, sections } = view.document;
    const page: Page = { view, ...parts };
    return (
        "<!doctype html>" +
        String(
            // oxlint-disable-next-line typescript/no-base-to-string -- hono JSXNode.toString() renders these sync element trees to HTML; the rule sees only its declared `string | Promise<string>` return.
            <html lang="en">
                <head>
                    <meta charset="utf-8" />
                    <meta http-equiv="Content-Security-Policy" content={pagePolicy(parts.scripts)} />
                    <meta name="viewport" content="width=device-width, initial-scale=1" />
                    <title>{title}</title>
                    <style>{raw(`${parts.fontFaces}\n${PAGE_CSS}`)}</style>
                </head>
                <body>
                    <Navigation sections={sections} />
                    <header class="report-hero texture-noise">
                        <div class="report-container">
                            <div class="report-content">
                                <p class="report-eyebrow">INFLEXA · ANALYSIS REPORT</p>
                                <h1 class="report-display">{title}</h1>
                            </div>
                        </div>
                    </header>
                    <main>
                        {sections.map((section, index) => (
                            <Band index={index}>
                                <Section page={page} section={section} depth={0} />
                            </Band>
                        ))}
                        {view.sources.length === 0 ? null : (
                            <Band index={sections.length}>
                                <h2 class="report-heading report-heading-3 report-ref-title">References</h2>
                                <ol class="report-references">
                                    {view.sources.map((source, index) => (
                                        <Source source={source} n={index + 1} view={view} />
                                    ))}
                                </ol>
                            </Band>
                        )}
                    </main>
                    <footer class="report-footer">
                        <div class="report-container">
                            <div class="report-content report-footer-row">
                                <span class="report-footer-title">{title}</span>
                                <span class="report-footer-note">Powered by Inflexa</span>
                            </div>
                        </div>
                    </footer>
                    {parts.scripts.map((script) => (
                        <script>{raw(script)}</script>
                    ))}
                </body>
            </html>,
        )
    );
}

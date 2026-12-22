/**
 * The Word file of a report: the OOXML parts of the report view in one zip.
 *
 * The bytes are a pure function of the view and the pictures: the parts hold no clock and no random id, and each zip
 * entry carries one fixed time.
 */

import { strToU8, zipSync, type Zippable } from "fflate";

import type { Block, MetricBlock } from "../contracts/report-blocks.js";
import type { ReportView, ReportViewSource } from "../contracts/report-view.js";
import { citationRecordOf } from "../report-model/reference-resolver.js";
import type { FigureImage, ImageBox } from "./figure-image.js";
import { citationKeyOf } from "./references.js";
import {
    cellText,
    externalId,
    figureCaption,
    figureNumbers,
    FILE_TABLE_ROW_LIMIT,
    fittedBox,
    groupedBlocks,
    sourceEntry,
    splitParagraphs,
    tableStatus,
} from "./report-text.js";

/** The picture of one chart or figure: a PNG, a JPEG, or a GIF, and its box in CSS pixels. */
export type DocumentPicture = FigureImage & ImageBox;

/** The pictures of one export, keyed by block id. An image that Word does not show has the value `undefined`. */
export type DocumentPictures = ReadonlyMap<string, DocumentPicture | undefined>;

/** The margins of the page, in millimeters. The side leaves a text column that holds a double journal column whole. */
const MARGIN_MM = { top: 16, side: 13 } as const;

/** The time of each zip entry. A DOS time counts from 1980, thus any fixed date after it serves. */
const ZIP_TIME = new Date(2000, 0, 1);

/** The EMU of one CSS pixel, at 96 pixels for each inch. */
const EMU_PER_PX = 9525;

/** The twips of one millimeter. */
const TWIPS_PER_MM = 1440 / 25.4;

const A4_TWIPS = { width: 11906, height: 16838 } as const;

/** The width of the text column in twips: the A4 width less the two side margins. */
const COLUMN_TWIPS = Math.round(A4_TWIPS.width - 2 * MARGIN_MM.side * TWIPS_PER_MM);

/** The widest picture in CSS pixels: the text column. A wider element shrinks to it, and keeps its ratio. */
export const WORD_COLUMN_PX = Math.floor((COLUMN_TWIPS / 1440) * 96);

/** The padding of a card at its left and its right, in twips. */
const CARD_PADDING_TWIPS = 160;

/** The widest picture inside a card, in CSS pixels. */
const CARD_COLUMN_PX = Math.floor(((COLUMN_TWIPS - 2 * CARD_PADDING_TWIPS) / 1440) * 96);

/** The room that the title and a caption of two lines take on the page of a picture, in CSS pixels. */
const CAPTION_ROOM_PX = 100;

/** The tallest picture, in CSS pixels, thus a card, its title, and its caption stand on one page. */
const PICTURE_MAX_HEIGHT_PX = Math.floor(((A4_TWIPS.height - 2 * MARGIN_MM.top * TWIPS_PER_MM) / 1440) * 96) - CAPTION_ROOM_PX;

/** The colors of the light look of the page. */
const INK = "111827";
const SOFT = "374151";
const QUIET = "6B7280";
const LINE = "E5E7EB";
const ACCENT = "4338CA";

/** The metric cards of one row. */
const METRICS_IN_ROW = 4;

const NS_W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const REL_TYPE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

/**
 * The XML text of a string. Each control character and each lone surrogate that XML 1.0 refuses drops out, and the
 * markup characters become references.
 */
function xmlText(text: string): string {
    let out = "";
    for (const char of text) {
        const code = char.codePointAt(0) ?? 0;
        if (code < 0x20 && char !== "\t" && char !== "\n" && char !== "\r") continue;
        if ((code >= 0xd800 && code <= 0xdfff) || code === 0xfffe || code === 0xffff) continue;
        if (char === "&") out += "&amp;";
        else if (char === "<") out += "&lt;";
        else if (char === ">") out += "&gt;";
        else if (char === '"') out += "&quot;";
        else out += char;
    }
    return out;
}

/** One run of text. A line break inside a paragraph reads as a space, the same as on the page. */
function run(text: string, props = ""): string {
    const collapsed = text.replaceAll("\r", "").replaceAll("\n", " ");
    return `<w:r>${props === "" ? "" : `<w:rPr>${props}</w:rPr>`}<w:t xml:space="preserve">${xmlText(collapsed)}</w:t></w:r>`;
}

/**
 * The raised number of a reference. It links to the entry of the reference list. The superscript of Word shrinks the text
 * to a size that no reader reads in a small label, thus the run states its own size and its own rise.
 */
function marker(n: number): string {
    return `<w:hyperlink w:anchor="${sourceMark(n)}" w:history="1">${run(`[${n}]`, `<w:color w:val="${ACCENT}"/><w:position w:val="7"/><w:sz w:val="16"/>`)}</w:hyperlink>`;
}

function sourceMark(n: number): string {
    return `ref${n}`;
}

function paragraph(body: string, style?: string, extra = ""): string {
    const props = style === undefined && extra === "" ? "" : `<w:pPr>${style === undefined ? "" : `<w:pStyle w:val="${style}"/>`}${extra}</w:pPr>`;
    return `<w:p>${props}${body}</w:p>`;
}

type Cell = { readonly body: string; readonly span?: number };
type Row = { readonly cells: readonly Cell[]; readonly header?: boolean };

/** A table over the text column in a thin border. A header row repeats on each page, and no row parts at a page break. */
function grid(columns: number, rows: readonly Row[], inside: "insideH" | "insideV", totalTwips = COLUMN_TWIPS): string {
    const width = Math.floor(totalTwips / columns);
    const cell = ({ body, span = 1 }: Cell): string =>
        `<w:tc><w:tcPr><w:tcW w:w="${width * span}" w:type="dxa"/>${span === 1 ? "" : `<w:gridSpan w:val="${span}"/>`}</w:tcPr>${body}</w:tc>`;
    const border = ["top", "left", "bottom", "right", inside].map((side) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="${LINE}"/>`).join("");
    const padding = ["top", "left", "bottom", "right"]
        .map((side, index) => `<w:${side} w:w="${index % 2 === 0 ? CARD_PADDING_TWIPS / 2 : CARD_PADDING_TWIPS}" w:type="dxa"/>`)
        .join("");
    return (
        `<w:tbl><w:tblPr><w:tblW w:w="${totalTwips}" w:type="dxa"/>` +
        `<w:tblBorders>${border}</w:tblBorders><w:tblLayout w:type="fixed"/><w:tblCellMar>${padding}</w:tblCellMar></w:tblPr>` +
        `<w:tblGrid>${`<w:gridCol w:w="${width}"/>`.repeat(columns)}</w:tblGrid>` +
        rows
            .map(({ cells, header }) => `<w:tr><w:trPr><w:cantSplit/>${header === true ? "<w:tblHeader/>" : ""}</w:trPr>${cells.map(cell).join("")}</w:tr>`)
            .join("") +
        `</w:tbl>`
    );
}

type Writer = {
    readonly view: ReportView;
    readonly pictures: DocumentPictures;
    readonly figures: ReadonlyMap<string, number>;
    readonly media: Map<string, Uint8Array>;
    readonly rels: string[];
    /** The id of each ordered list, from 2. The bullet list takes 1. */
    readonly orderedLists: number[];
};

/** One inline picture at its box, shrunk to the text column. Each picture adds one media part and one relationship. */
function picture(writer: Writer, image: DocumentPicture, name: string): string {
    const index = writer.media.size + 1;
    const file = `image${index}.${image.mediaType.slice("image/".length)}`;
    writer.media.set(`word/media/${file}`, image.bytes);
    const relId = `rIdImage${index}`;
    writer.rels.push(`<Relationship Id="${relId}" Type="${REL_TYPE}/image" Target="media/${file}"/>`);
    const box = fittedBox(image.widthPx, image.heightPx, CARD_COLUMN_PX, PICTURE_MAX_HEIGHT_PX);
    const cx = Math.round(box.widthPx * EMU_PER_PX);
    const cy = Math.round(box.heightPx * EMU_PER_PX);
    const label = xmlText(name);
    return (
        "<w:r>" +
        `<w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${index}" name="Picture ${index}" descr="${label}"/>` +
        `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
        `<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${index}" name="${file}"/><pic:cNvPicPr/></pic:nvPicPr>` +
        `<pic:blipFill><a:blip r:embed="${relId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
        `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>` +
        `</a:graphicData></a:graphic></wp:inline></w:drawing>` +
        "</w:r>"
    );
}

function markers(writer: Writer, id: string): string {
    const of = Object.hasOwn(writer.view.markers, id) ? writer.view.markers[id] : undefined;
    return (of ?? []).map(marker).join("");
}

const KEEP_NEXT = "<w:keepNext/>";

/** A chart or an image: its card with the title and the picture, then the caption on the same page. */
function figure(writer: Writer, block: Extract<Block, { kind: "chart" | "figure" }>): string {
    const title = block.kind === "chart" ? block.title : undefined;
    const body =
        (title === undefined ? "" : paragraph(run(title), "CardTitle")) + paragraph(pictureOf(writer, block.id, title ?? block.caption ?? block.id), "Picture");
    const caption = run(figureCaption(writer.figures.get(block.id), block.caption)) + markers(writer, block.id);
    return grid(1, [{ cells: [{ body }] }], "insideH") + paragraph(caption, "Caption");
}

function metricCell(writer: Writer, metric: MetricBlock | undefined): Cell {
    if (metric === undefined) return { body: paragraph("") };
    const value = Object.hasOwn(writer.view.values, metric.id) ? writer.view.values[metric.id] : undefined;
    const label = run(metric.label) + markers(writer, metric.id);
    return { body: paragraph(label, "MetricLabel") + paragraph(run(value?.type === "metric" ? value.text : ""), "MetricValue") };
}

/** A paragraph with no text. Word joins two tables that touch, and it parts them where one stands between them. */
const GAP = paragraph("", "Gap");

/** The paragraphs of a prose, with `tail` at the end of the last one. */
function prose(text: string, tail = ""): string {
    const paragraphs = splitParagraphs(text);
    if (paragraphs.length === 0) return tail === "" ? "" : paragraph(tail);
    return paragraphs.map((part, index) => paragraph(run(part) + (index === paragraphs.length - 1 ? tail : ""))).join("");
}

/** The text in place of an image that Word does not show, for example a WebP. */
const NO_WORD_PICTURE = "This image has a format that Word does not show. The HTML file of the report shows it.";

function pictureOf(writer: Writer, id: string, name: string): string {
    const image = writer.pictures.get(id);
    return image === undefined ? run(NO_WORD_PICTURE) : picture(writer, image, name);
}

/** One group of siblings: a run of metrics reads as the rows of one table, and each other block stands alone. */
function group(writer: Writer, blocks: readonly Block[], depth: number): string {
    const metrics = blocks.flatMap((block) => (block.kind === "metric" ? [block] : []));
    if (metrics.length === 0) return blocks.map((block) => node(writer, block, depth)).join("");
    const columns = Math.min(metrics.length, METRICS_IN_ROW);
    const rows: Row[] = [];
    for (let from = 0; from < metrics.length; from += columns) {
        rows.push({ cells: Array.from({ length: columns }, (_, index) => metricCell(writer, metrics[from + index])) });
    }
    return grid(columns, rows, "insideV", columns === 1 ? Math.floor(COLUMN_TWIPS / 3) : COLUMN_TWIPS) + GAP;
}

function node(writer: Writer, block: Block, depth: number): string {
    const value = Object.hasOwn(writer.view.values, block.id) ? writer.view.values[block.id] : undefined;
    switch (block.kind) {
        case "section":
            return (
                paragraph(run(block.title), `Heading${String(Math.min(depth + 1, 3))}`) +
                groupedBlocks(block.blocks)
                    .map((blocks) => group(writer, blocks, depth + 1))
                    .join("")
            );
        case "text":
            return prose(block.content.prose) + (block.content.list === undefined ? "" : list(writer, block.content.list));
        case "claim":
            return prose(block.content.prose, markers(writer, block.id));
        case "metric":
            return group(writer, [block], depth);
        case "table": {
            if (value?.type !== "table") return "";
            const { columns } = value;
            const right = columns.map(({ filter }) => (filter === "number" ? '<w:jc w:val="right"/>' : ""));
            const title: Row[] =
                block.title === undefined && markers(writer, block.id) === ""
                    ? []
                    : [{ header: true, cells: [{ body: paragraph(run(block.title ?? "") + markers(writer, block.id), "CardTitle"), span: columns.length }] }];
            const head = { header: true, cells: columns.map(({ label }, index) => ({ body: paragraph(run(label), "TableHead", right[index]) })) };
            const rows = value.rows.slice(0, FILE_TABLE_ROW_LIMIT).map((row): Row => ({
                cells: columns.map((column, index) => ({ body: paragraph(run(cellText(row[index], column)), "TableText", right[index]) })),
            }));
            return (
                (columns.length === 0 ? "" : grid(columns.length, [...title, head, ...rows], "insideH")) +
                paragraph(run(tableStatus(block, value)), "Caption") +
                (block.caption === undefined ? "" : paragraph(run(block.caption), "Caption"))
            );
        }
        case "chart":
        case "figure":
            return figure(writer, block);
        case "citation": {
            const record = citationRecordOf(writer.view.citations, citationKeyOf(block.binding));
            const text =
                (record === undefined ? "" : run(`${record.citation} `, `<w:b/><w:color w:val="${INK}"/>`)) +
                (block.note === undefined ? "" : run(`${block.note} `)) +
                run(externalId(block.binding), `<w:color w:val="${QUIET}"/>`);
            return grid(1, [{ cells: [{ body: paragraph(text + markers(writer, block.id), "TableText") }] }], "insideH") + GAP;
        }
    }
}

function list(writer: Writer, { ordered, items }: { readonly ordered: boolean; readonly items: readonly string[] }): string {
    let numId = 1;
    if (ordered) {
        numId = writer.orderedLists.length + 2;
        writer.orderedLists.push(numId);
    }
    return items.map((text) => paragraph(run(text), "ListParagraph", `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${numId}"/></w:numPr>`)).join("");
}

/** One entry of the reference list: its line, and its chain, because paper has no press. */
function sourceText(source: ReportViewSource, n: number, view: ReportView): string {
    const { label, chain } = sourceEntry(source, view.citations);
    const mark = `<w:bookmarkStart w:id="${n}" w:name="${sourceMark(n)}"/>${run(`[${n}]`, `<w:color w:val="${ACCENT}"/>`)}<w:bookmarkEnd w:id="${n}"/>`;
    return (
        paragraph(mark + run(` ${label}`), "Source") +
        chain
            .map(({ part, value }, index) =>
                paragraph(`${run(part, `<w:color w:val="${QUIET}"/>`)}<w:r><w:tab/></w:r>${run(value)}`, "Chain", index < chain.length - 1 ? KEEP_NEXT : ""),
            )
            .join("")
    );
}

function numberingXml(orderedLists: readonly number[]): string {
    const level = (format: string, text: string): string =>
        `<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${text}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl>`;
    return (
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="${NS_W}">` +
        `<w:abstractNum w:abstractNumId="0">${level("bullet", "•")}</w:abstractNum>` +
        `<w:abstractNum w:abstractNumId="1">${level("decimal", "%1.")}</w:abstractNum>` +
        `<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>` +
        orderedLists
            .map(
                (numId) =>
                    `<w:num w:numId="${numId}"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/></w:lvlOverride></w:num>`,
            )
            .join("") +
        `</w:numbering>`
    );
}

/** One paragraph style. The sizes are the sizes of the page in points, and Word counts them in half points. */
type ParagraphStyle = {
    readonly id: string;
    readonly name: string;
    readonly paragraph: string;
    readonly run: string;
};

const spacing = (before: number, after: number, line = 288): string =>
    `<w:spacing w:before="${before}" w:after="${after}" w:line="${line}" w:lineRule="auto"/>`;
const type = (halfPoints: number, color: string): string => `<w:color w:val="${color}"/><w:sz w:val="${halfPoints}"/>`;

const PARAGRAPH_STYLES: readonly ParagraphStyle[] = [
    { id: "Title", name: "Title", paragraph: `${KEEP_NEXT}${spacing(0, 240, 264)}`, run: `<w:b/>${type(40, INK)}` },
    { id: "Heading1", name: "heading 1", paragraph: `${KEEP_NEXT}${spacing(320, 100)}<w:outlineLvl w:val="0"/>`, run: `<w:b/>${type(26, INK)}` },
    { id: "Heading2", name: "heading 2", paragraph: `${KEEP_NEXT}${spacing(260, 100)}<w:outlineLvl w:val="1"/>`, run: `<w:b/>${type(22, INK)}` },
    { id: "Heading3", name: "heading 3", paragraph: `${KEEP_NEXT}${spacing(220, 80)}<w:outlineLvl w:val="2"/>`, run: `<w:b/>${type(22, SOFT)}` },
    { id: "CardTitle", name: "Card Title", paragraph: `${KEEP_NEXT}${spacing(0, 60)}`, run: `<w:b/>${type(18, INK)}` },
    { id: "Picture", name: "Picture", paragraph: `${KEEP_NEXT}${spacing(0, 0, 240)}<w:jc w:val="center"/>`, run: "" },
    { id: "Caption", name: "caption", paragraph: spacing(100, 200), run: type(20, QUIET) },
    { id: "MetricLabel", name: "Metric Label", paragraph: `${KEEP_NEXT}${spacing(0, 20)}`, run: type(18, QUIET) },
    { id: "MetricValue", name: "Metric Value", paragraph: spacing(0, 0), run: `<w:b/>${type(30, INK)}` },
    { id: "TableHead", name: "Table Head", paragraph: `${KEEP_NEXT}${spacing(0, 0)}`, run: type(18, QUIET) },
    { id: "TableText", name: "Table Text", paragraph: spacing(0, 0), run: type(19, INK) },
    { id: "ListParagraph", name: "List Paragraph", paragraph: spacing(0, 60, 320), run: "" },
    { id: "Gap", name: "Gap", paragraph: spacing(0, 0, 240), run: "" },
    { id: "Source", name: "Source", paragraph: `${KEEP_NEXT}${spacing(100, 20)}`, run: type(20, SOFT) },
    {
        id: "Chain",
        name: "Source Chain",
        paragraph: `<w:tabs><w:tab w:val="left" w:pos="1200"/></w:tabs>${spacing(0, 20, 264)}<w:ind w:left="1200" w:hanging="840"/>`,
        run: `<w:rFonts w:ascii="Courier New" w:hAnsi="Courier New" w:cs="Courier New"/>${type(17, INK)}`,
    },
];

const STYLES_XML =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="${NS_W}">` +
    `<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Inter" w:hAnsi="Inter" w:cs="Inter"/>${type(22, SOFT)}</w:rPr></w:rPrDefault>` +
    `<w:pPrDefault><w:pPr>${spacing(0, 160, 320)}</w:pPr></w:pPrDefault></w:docDefaults>` +
    `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>` +
    PARAGRAPH_STYLES.map(
        (style) =>
            `<w:style w:type="paragraph" w:styleId="${style.id}"><w:name w:val="${style.name}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>` +
            `<w:pPr>${style.paragraph}</w:pPr>${style.run === "" ? "" : `<w:rPr>${style.run}</w:rPr>`}</w:style>`,
    ).join("") +
    `</w:styles>`;

/** The TTF files of Inter that a Word file embeds, thus a machine with no Inter shows the same type. */
export type DocumentFonts = { readonly regular: Uint8Array; readonly bold: Uint8Array };

/** The key of the embedded fonts. Any fixed GUID serves, and a fixed one keeps the bytes of the file the same. */
const FONT_KEY = "6B1F0C2A-7D3E-4F58-9A64-2C8E5B7D1F90";

/** A font as a Word file holds it: ECMA-376 (part 4, 2.8.1) masks its first 32 bytes with the reversed bytes of the key. */
function maskedFont(ttf: Uint8Array): Uint8Array {
    const key = Buffer.from(FONT_KEY.replaceAll("-", ""), "hex").reverse();
    return ttf.map((byte, index) => (index < 32 ? byte ^ (key[index % key.length] ?? 0) : byte));
}

/** Word takes the alternate where it does not read the embedded files. */
const FONT_TABLE_XML =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:fonts xmlns:w="${NS_W}" xmlns:r="${NS_R}">` +
    `<w:font w:name="Inter"><w:altName w:val="Arial"/><w:family w:val="swiss"/><w:pitch w:val="variable"/>` +
    `<w:embedRegular r:id="rIdRegular" w:fontKey="{${FONT_KEY}}"/><w:embedBold r:id="rIdBold" w:fontKey="{${FONT_KEY}}"/></w:font></w:fonts>`;

/** Write a view to the bytes of one Word file. `pictures` holds the picture of each chart and of each figure. */
export function writeDocx(view: ReportView, pictures: DocumentPictures, fonts: DocumentFonts): Uint8Array {
    const { title, sections } = view.document;
    const writer: Writer = { view, pictures, figures: figureNumbers(sections), media: new Map(), rels: [], orderedLists: [] };
    const body = [
        paragraph(run(title), "Title"),
        ...sections.map((section) => node(writer, section, 0)),
        ...(view.sources.length === 0
            ? []
            : [paragraph(run("References"), "Heading1"), ...view.sources.map((source, index) => sourceText(source, index + 1, view))]),
    ].join("");
    const margin = { top: Math.round(MARGIN_MM.top * TWIPS_PER_MM), side: Math.round(MARGIN_MM.side * TWIPS_PER_MM) };
    const section = `<w:sectPr><w:pgSz w:w="${A4_TWIPS.width}" w:h="${A4_TWIPS.height}"/><w:pgMar w:top="${margin.top}" w:right="${margin.side}" w:bottom="${margin.top}" w:left="${margin.side}" w:header="0" w:footer="0" w:gutter="0"/></w:sectPr>`;
    const documentXml =
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<w:document xmlns:w="${NS_W}" xmlns:r="${NS_R}" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><w:body>${body}${section}</w:body></w:document>`;

    const parts: Zippable = {
        "[Content_Types].xml": strToU8(
            `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
                `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpeg" ContentType="image/jpeg"/><Default Extension="gif" ContentType="image/gif"/><Default Extension="odttf" ContentType="application/vnd.openxmlformats-officedocument.obfuscatedFont"/>` +
                `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
                `<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>` +
                `<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>` +
                `<Override PartName="/word/fontTable.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.fontTable+xml"/>` +
                `<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>` +
                `<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`,
        ),
        "_rels/.rels": strToU8(
            `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
                `<Relationship Id="rId1" Type="${REL_TYPE}/officeDocument" Target="word/document.xml"/>` +
                `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`,
        ),
        "docProps/core.xml": strToU8(
            `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">` +
                `<dc:title>${xmlText(title)}</dc:title></cp:coreProperties>`,
        ),
        "word/document.xml": strToU8(documentXml),
        "word/styles.xml": strToU8(STYLES_XML),
        // With no compatibility mode, Word lays the border of a table out left of the text.
        "word/settings.xml": strToU8(
            `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:settings xmlns:w="${NS_W}"><w:embedTrueTypeFonts/><w:compat>` +
                `<w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>`,
        ),
        "word/fontTable.xml": strToU8(FONT_TABLE_XML),
        "word/_rels/fontTable.xml.rels": strToU8(
            `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
                `<Relationship Id="rIdRegular" Type="${REL_TYPE}/font" Target="fonts/font1.odttf"/><Relationship Id="rIdBold" Type="${REL_TYPE}/font" Target="fonts/font2.odttf"/></Relationships>`,
        ),
        "word/fonts/font1.odttf": maskedFont(fonts.regular),
        "word/fonts/font2.odttf": maskedFont(fonts.bold),
        "word/numbering.xml": strToU8(numberingXml(writer.orderedLists)),
        "word/_rels/document.xml.rels": strToU8(
            `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
                `<Relationship Id="rIdStyles" Type="${REL_TYPE}/styles" Target="styles.xml"/><Relationship Id="rIdSettings" Type="${REL_TYPE}/settings" Target="settings.xml"/><Relationship Id="rIdFonts" Type="${REL_TYPE}/fontTable" Target="fontTable.xml"/><Relationship Id="rIdNumbering" Type="${REL_TYPE}/numbering" Target="numbering.xml"/>${writer.rels.join("")}</Relationships>`,
        ),
        ...Object.fromEntries(writer.media),
    };
    return zipSync(parts, { mtime: ZIP_TIME });
}

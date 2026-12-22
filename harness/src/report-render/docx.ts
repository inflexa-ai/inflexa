/**
 * The Word file of a report: the OOXML parts of the report view in one zip.
 *
 * The bytes are a pure function of the view and the pictures: the parts hold no clock and no random id, and each zip
 * entry carries one fixed time.
 */

import { strToU8, zipSync, type Zippable } from "fflate";

import type { Block } from "../contracts/report-blocks.js";
import type { ReportView, ReportViewSource } from "../contracts/report-view.js";
import { citationRecordOf } from "../report-model/reference-resolver.js";
import type { FigureImage, ImageBox } from "./figure-image.js";
import { citationKeyOf } from "./references.js";
import { cellText, FILE_TABLE_ROW_LIMIT, fittedBox, groupedBlocks, hashHead, referenceText, splitParagraphs, tableStatus } from "./report-text.js";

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

function marker(n: number): string {
    return run(` [${n}]`, '<w:color w:val="576DEA"/>');
}

function paragraph(body: string, style?: string, extra = ""): string {
    const props = style === undefined && extra === "" ? "" : `<w:pPr>${style === undefined ? "" : `<w:pStyle w:val="${style}"/>`}${extra}</w:pPr>`;
    return `<w:p>${props}${body}</w:p>`;
}

/** A table with one header row that repeats on each page, and equal columns over the text column. No column gives no table. */
function table(header: readonly string[], rows: readonly (readonly string[])[], headerTail: readonly string[] = []): string {
    if (header.length === 0) return "";
    const width = Math.floor(COLUMN_TWIPS / header.length);
    const cell = (body: string): string => `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/></w:tcPr>${paragraph(body, "TableText")}</w:tc>`;
    const head = `<w:tr><w:trPr><w:tblHeader/></w:trPr>${header.map((text, index) => cell(run(text, "<w:b/>") + (headerTail[index] ?? ""))).join("")}</w:tr>`;
    const body = rows.map((row) => `<w:tr><w:trPr><w:cantSplit/></w:trPr>${row.map((text) => cell(run(text))).join("")}</w:tr>`).join("");
    const border = '<w:bottom w:val="single" w:sz="4" w:space="0" w:color="E2E8F0"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="F1F5F9"/>';
    return (
        `<w:tbl><w:tblPr><w:tblW w:w="${COLUMN_TWIPS}" w:type="dxa"/><w:tblBorders>${border}</w:tblBorders></w:tblPr>` +
        `<w:tblGrid>${header.map(() => `<w:gridCol w:w="${width}"/>`).join("")}</w:tblGrid>${head}${body}</w:tbl>`
    );
}

type Writer = {
    readonly view: ReportView;
    readonly pictures: DocumentPictures;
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
    const box = fittedBox(image.widthPx, image.heightPx, WORD_COLUMN_PX);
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

function titled(writer: Writer, id: string, title: string | undefined): string {
    return paragraph(run(title ?? "", "<w:b/>") + markers(writer, id), "BlockTitle");
}

function caption(text: string | undefined): string {
    return text === undefined ? "" : paragraph(run(text), "Caption");
}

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

/** One group of siblings: a run of metrics reads as one row of a table, and each other block stands alone. */
function group(writer: Writer, blocks: readonly Block[], depth: number): string {
    const metrics = blocks.flatMap((block) => (block.kind === "metric" ? [block] : []));
    if (metrics.length === 0) return blocks.map((block) => node(writer, block, depth)).join("");
    const row = metrics.map(({ id }) => {
        const value = Object.hasOwn(writer.view.values, id) ? writer.view.values[id] : undefined;
        return value?.type === "metric" ? value.text : "";
    });
    return (
        table(
            metrics.map((metric) => metric.label),
            [row],
            metrics.map((metric) => markers(writer, metric.id)),
        ) + paragraph("")
    );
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
            const rows = value.rows.slice(0, FILE_TABLE_ROW_LIMIT).map((row) => value.columns.map((column, index) => cellText(row[index], column)));
            return (
                titled(writer, block.id, block.title) +
                table(
                    value.columns.map((column) => column.label),
                    rows,
                ) +
                paragraph(run(tableStatus(block, value)), "Caption") +
                caption(block.caption)
            );
        }
        case "chart":
            return titled(writer, block.id, block.title) + paragraph(pictureOf(writer, block.id, block.title ?? block.id)) + caption(block.caption);
        case "figure":
            return paragraph(pictureOf(writer, block.id, block.caption ?? block.id) + markers(writer, block.id)) + caption(block.caption);
        case "citation": {
            const key = citationKeyOf(block.binding);
            const parts = [citationRecordOf(writer.view.citations, key)?.citation, block.note, key].filter((part) => part !== undefined);
            return paragraph(run(parts.join(" ")) + markers(writer, block.id));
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

/** One entry of the reference list as one line of text. */
function sourceText(source: ReportViewSource, view: ReportView): string {
    const { kind, paths, paper } = referenceText(source.reference, view.citations);
    const named = paths.map(({ path, detail }) => (detail === undefined ? path : `${path}, ${detail}`)).join(" and ");
    const cited = [paper?.citation, paper?.key].filter((part) => part !== undefined).join(" ");
    const { derivation } = source;
    const chain =
        derivation === undefined
            ? ""
            : `, derived from ${derivation.sources.map(({ path, hash }) => `${path} (${hashHead(hash)})`).join(" and ")} by script ${hashHead(derivation.scriptHash)}`;
    return `${kind} ${named}${cited}${chain}`;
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

const STYLES_XML =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="${NS_W}">` +
    `<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Helvetica" w:hAnsi="Helvetica" w:cs="Arial"/><w:sz w:val="21"/><w:color w:val="334155"/></w:rPr></w:rPrDefault>` +
    `<w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>` +
    `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>` +
    [
        { id: "Title", name: "Title", size: 40, after: 240, outline: undefined },
        { id: "Heading1", name: "heading 1", size: 28, after: 120, outline: 0 },
        { id: "Heading2", name: "heading 2", size: 24, after: 80, outline: 1 },
        { id: "Heading3", name: "heading 3", size: 21, after: 80, outline: 2 },
    ]
        .map(
            ({ id, name, size, after, outline }) =>
                `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>` +
                `<w:pPr><w:keepNext/><w:spacing w:before="240" w:after="${after}"/>${outline === undefined ? "" : `<w:outlineLvl w:val="${outline}"/>`}</w:pPr>` +
                `<w:rPr><w:b/><w:color w:val="0F172A"/><w:sz w:val="${size}"/></w:rPr></w:style>`,
        )
        .join("") +
    `<w:style w:type="paragraph" w:styleId="BlockTitle"><w:name w:val="Block Title"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="160" w:after="60"/></w:pPr><w:rPr><w:color w:val="0F172A"/></w:rPr></w:style>` +
    `<w:style w:type="paragraph" w:styleId="Caption"><w:name w:val="caption"/><w:basedOn w:val="Normal"/><w:rPr><w:sz w:val="17"/><w:color w:val="64748B"/></w:rPr></w:style>` +
    `<w:style w:type="paragraph" w:styleId="TableText"><w:name w:val="Table Text"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="0"/></w:pPr><w:rPr><w:sz w:val="17"/></w:rPr></w:style>` +
    `<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="60"/></w:pPr></w:style>` +
    `</w:styles>`;

/** Write a view to the bytes of one Word file. `pictures` holds the picture of each chart and of each figure. */
export function writeDocx(view: ReportView, pictures: DocumentPictures): Uint8Array {
    const { title, sections } = view.document;
    const writer: Writer = { view, pictures, media: new Map(), rels: [], orderedLists: [] };
    const body = [
        paragraph(run(title), "Title"),
        ...sections.map((section) => node(writer, section, 0)),
        ...(view.sources.length === 0
            ? []
            : [
                  paragraph(run("References"), "Heading1"),
                  ...view.sources.map((source, index) => paragraph(run(`[${index + 1}] ${sourceText(source, view)}`), "Caption")),
              ]),
    ].join("");
    const margin = { top: Math.round(MARGIN_MM.top * TWIPS_PER_MM), side: Math.round(MARGIN_MM.side * TWIPS_PER_MM) };
    const section = `<w:sectPr><w:pgSz w:w="${A4_TWIPS.width}" w:h="${A4_TWIPS.height}"/><w:pgMar w:top="${margin.top}" w:right="${margin.side}" w:bottom="${margin.top}" w:left="${margin.side}" w:header="0" w:footer="0" w:gutter="0"/></w:sectPr>`;
    const documentXml =
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<w:document xmlns:w="${NS_W}" xmlns:r="${NS_R}" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><w:body>${body}${section}</w:body></w:document>`;

    const parts: Zippable = {
        "[Content_Types].xml": strToU8(
            `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
                `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpeg" ContentType="image/jpeg"/><Default Extension="gif" ContentType="image/gif"/>` +
                `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
                `<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>` +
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
        "word/numbering.xml": strToU8(numberingXml(writer.orderedLists)),
        "word/_rels/document.xml.rels": strToU8(
            `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
                `<Relationship Id="rIdStyles" Type="${REL_TYPE}/styles" Target="styles.xml"/><Relationship Id="rIdNumbering" Type="${REL_TYPE}/numbering" Target="numbering.xml"/>${writer.rels.join("")}</Relationships>`,
        ),
        ...Object.fromEntries(writer.media),
    };
    return zipSync(parts, { mtime: ZIP_TIME });
}

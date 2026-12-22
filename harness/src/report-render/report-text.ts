/** The text that the HTML file and the Word file of a report print alike. */

import type { Block, SectionBlock, TableBlock } from "../contracts/report-blocks.js";
import { declaredForColumn, type ArtifactTableReference, type ArtifactValueReference, type CitationReference } from "../contracts/report-reference.js";
import type { ReportView, ReportViewColumn, ReportViewSource, ReportViewTable } from "../contracts/report-view.js";
import { splitLines } from "../lib/text.js";
import { citationRecordOf } from "../report-model/reference-resolver.js";
import { formatTableCell } from "./number-format.js";
import { citationKeyOf } from "./references.js";

/** The rows of one table that a file prints. A file lays out each row at once, and a table of more rows takes hundreds of pages. */
export const FILE_TABLE_ROW_LIMIT = 1000;

/** The paragraphs of a prose, split on a blank line. An empty part drops out. */
export function splitParagraphs(prose: string): string[] {
    const paragraphs: string[][] = [[]];
    for (const line of splitLines(prose)) {
        if (line.trim() === "") paragraphs.push([]);
        else paragraphs.at(-1)?.push(line);
    }
    return paragraphs.filter((lines) => lines.length > 0).map((lines) => lines.join("\n").trim());
}

/** The children of a section, with each run of metric siblings as one group. */
export function groupedBlocks(blocks: SectionBlock["blocks"]): Block[][] {
    const groups: Block[][] = [];
    for (const block of blocks) {
        const last = groups.at(-1);
        if (block.kind === "metric" && last?.[0]?.kind === "metric") last.push(block);
        else groups.push([block]);
    }
    return groups;
}

/** The declared label of a column, or its name with each underscore as a space. */
export function columnLabel(binding: ArtifactTableReference, name: string): string {
    return declaredForColumn(binding.columnLabels, name) ?? name.replaceAll("_", " ");
}

/** The count of the rows that a file shows against the rows of the artifact, and the rule of the binding that kept them. */
export function tableStatus(block: TableBlock, table: ReportViewTable): string {
    const shown = Math.min(table.rows.length, FILE_TABLE_ROW_LIMIT);
    const total = `${formatTableCell(table.total, "compact-scientific")} rows`;
    const count = shown === table.total ? total : `${formatTableCell(shown, "compact-scientific")} of ${total}`;
    const bound = block.binding.rowBound;
    if (bound === undefined) return count;
    const end = bound.order === "asc" ? "lowest" : "top";
    return `${count} · ${end} ${formatTableCell(bound.count, "compact-scientific")} by ${columnLabel(block.binding, bound.column)}`;
}

export function cellText(cell: string | number | null | undefined, column: ReportViewColumn): string {
    return cell === null || cell === undefined ? "" : formatTableCell(cell, column.kind, column.bound);
}

/** The cell that a value reference reads, for a person. */
export function describeLocator(locator: ArtifactValueReference["locator"]): string {
    if (locator.row !== undefined) return `column ${locator.column}, row ${locator.row}`;
    const filter = locator.rowFilter;
    if (filter !== undefined) return `column ${locator.column}, row where ${filter.column} ${filter.op} ${String(filter.value)}`;
    return `column ${locator.column}`;
}

/** The external id of a paper as a person writes it, for example `PMID 31423041`. */
export function externalId({ idKind, id }: CitationReference): string {
    return `${idKind === "arxiv" ? "arXiv" : idKind.toUpperCase()} ${id}`;
}

/** The address of a paper. */
export function paperUrl({ idKind, id }: CitationReference): string {
    // A DOI holds a slash, and the resolver reads it as it is.
    const path = id.split("/").map(encodeURIComponent).join("/");
    switch (idKind) {
        case "pmid":
            return `https://pubmed.ncbi.nlm.nih.gov/${path}/`;
        case "doi":
            return `https://doi.org/${path}`;
        case "arxiv":
            return `https://arxiv.org/abs/${path}`;
    }
}

/** One entry of the reference list: its one line, and the chain from the first inputs to the source. */
export type SourceEntry = {
    readonly label: string;
    readonly chain: ReadonlyArray<{ readonly part: string; readonly value: string; readonly url?: string | undefined }>;
};

export function sourceEntry(source: ReportViewSource, citations: ReportView["citations"]): SourceEntry {
    const { reference, derivation } = source;
    const made = derivation === undefined ? [] : derivationChain(derivation);
    switch (reference.kind) {
        case "citation": {
            const record = citationRecordOf(citations, citationKeyOf(reference));
            const id = externalId(reference);
            const url = paperUrl(reference);
            return {
                label: record === undefined ? id : `${record.citation} · ${id}`,
                chain: [{ part: "paper", value: url, url }, ...(record?.description === undefined ? [] : [{ part: "about", value: record.description }])],
            };
        }
        case "derivation": {
            const files = [...new Set(reference.inputs.map(({ path }) => fileName(path)))].join(", ");
            return {
                label: `${reference.op} of ${files}`,
                chain: [
                    ...made,
                    ...reference.inputs.map(({ path, locator, hash }) => ({
                        part: "input",
                        value: `${path} · ${describeLocator(locator)} · ${hashHead(hash)}`,
                    })),
                ],
            };
        }
        case "artifact-value":
        case "artifact-table":
        case "artifact-file": {
            const place = reference.kind === "artifact-value" ? ` · ${describeLocator(reference.locator)}` : "";
            const step = source.step === undefined ? "" : ` — ${source.step.name} · ${source.step.id}`;
            return {
                label: `${fileName(reference.path)}${place}${step}`,
                chain: [...made, { part: "output", value: `${reference.path} · ${hashHead(reference.hash)}` }],
            };
        }
    }
}

function derivationChain({ sources, scriptName, scriptHash }: NonNullable<ReportViewSource["derivation"]>): SourceEntry["chain"] {
    const script = scriptName === undefined ? hashHead(scriptHash) : `${scriptName} · ${hashHead(scriptHash)}`;
    return [...sources.map(({ path, hash }) => ({ part: "input", value: `${path} · ${hashHead(hash)}` })), { part: "script", value: script }];
}

function fileName(path: string): string {
    return path.slice(path.lastIndexOf("/") + 1);
}

/** The number of each chart and each figure of a report, by the block id. One sequence numbers the two kinds. */
export function figureNumbers(sections: readonly SectionBlock[]): ReadonlyMap<string, number> {
    const numbers = new Map<string, number>();
    const visit = (blocks: readonly Block[]): void => {
        for (const block of blocks) {
            if (block.kind === "section") visit(block.blocks);
            else if (block.kind === "chart" || block.kind === "figure") numbers.set(block.id, numbers.size + 1);
        }
    };
    visit(sections);
    return numbers;
}

/** The text below a chart or a figure. */
export function figureCaption(number: number | undefined, caption: string | undefined): string {
    return [`Figure ${String(number)}.`, caption].filter((part) => part !== undefined).join(" ");
}

/** The head of a content hash, long enough to compare two files by sight. */
export function hashHead(hash: string): string {
    return hash.slice(hash.lastIndexOf(":") + 1).slice(0, 12);
}

/** The box of a picture inside a largest box. A larger picture shrinks, and it keeps its ratio. */
export function fittedBox(widthPx: number, heightPx: number, maxWidthPx: number, maxHeightPx: number): { readonly widthPx: number; readonly heightPx: number } {
    const scale = Math.min(1, maxWidthPx / widthPx, maxHeightPx / heightPx);
    return { widthPx: widthPx * scale, heightPx: heightPx * scale };
}

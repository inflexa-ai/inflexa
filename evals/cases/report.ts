/**
 * The decision cases of the report agent of a report session.
 *
 * The first message of a session is its seed: the brief that `start_report_session` carried. The pinned evidence
 * is a differential expression run: a results table, a volcano plot, and a synthesis. Each tool gives a canned
 * answer, and the authoring tools land each block.
 */

import { isUnknownArray } from "@inflexa-ai/harness/lib/unknown-array.js";
import { parseUnknownRecord } from "@inflexa-ai/harness/lib/unknown-containers.js";
import { pagePicture } from "@inflexa-ai/harness/report-render/block-picture.js";
import { deriveChart } from "@inflexa-ai/harness/report-render/chart.js";
import { createDrawSvg } from "@inflexa-ai/harness/report-render/picture.js";
import { tableFileName } from "@inflexa-ai/harness/tools/script/file-tools.js";
import type { PreviewReportResult, PrintedBlock } from "@inflexa-ai/harness/tools/report-session/preview-report.js";
import { withToolResultImages, type ToolResultImage } from "@inflexa-ai/harness/tools/define-tool.js";

import { exponentWarnings, numeralWarnings } from "@inflexa-ai/harness/report-model/block-walk.js";
import { unpinnedPmids } from "@inflexa-ai/harness/report-model/draft-operations.js";
import { parseJsonAs } from "@inflexa-ai/harness/lib/parse-json.js";
import type { ChartBlock, SectionBlock } from "@inflexa-ai/harness/contracts/report-blocks.js";
import { formatReportBriefSeed } from "@inflexa-ai/harness/contracts/report-brief.js";
import { z } from "zod";

import type { ScriptedResult, ToolScript } from "../lib/agent.js";
import {
    all,
    assistantText,
    atMost,
    before,
    callsAny,
    decides,
    never,
    neverSays,
    priorCall,
    says,
    userMessage,
    type EvalCase,
    type Grader,
    type TrialCall,
} from "../lib/case.js";

const DE_TABLE = "runs/0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11/differential-expression/output/de_results.csv";
const VOLCANO_PNG = "runs/0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11/differential-expression/figures/volcano.png";
const SYNTHESIS_PATH = "runs/0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11/synthesis.json";
const COLUMNS = ["gene_id", "symbol", "log2FoldChange", "padj"];

/** The seed text of a brief. A brief with no finding is thin. */
function seed(objective: string, finding?: string): string {
    return formatReportBriefSeed({
        title: "Treatment response for the lab",
        objective,
        audience: ["The members of the lab"],
        findings: finding === undefined ? [] : [finding],
        exclusions: [],
        openQuestions: [],
    });
}

/** The rows of the results table: 610 significant genes, 412 up and 198 down. */
const DE_ROWS = Array.from({ length: 610 }, (_, i) => {
    const up = !(i % 3 === 2 && i >= 5 && i <= 596);
    const symbol = ["ISG15", "MX1", "IFIT1"][i] ?? `LOC${105_000 + i * 7}`;
    return {
        gene_id: `ENSG${String(100_000 + i * 13).padStart(11, "0")}`,
        symbol,
        log2FoldChange: (up ? 1 : -1) * (i < 3 ? 4 - i * 0.45 : 1.1 + ((i * 37) % 200) / 100),
        padj: 1e-38 * 1.12 ** i,
    };
});

const LISTING = {
    outcome: "listed",
    artifacts: [
        { path: DE_TABLE, fileType: "output", columnCount: 4 },
        { path: VOLCANO_PNG, fileType: "figure" },
        { path: SYNTHESIS_PATH, fileType: "synthesis" },
    ],
    total: 3,
    truncated: false,
    citations: [],
};

const SYNTHESIS = JSON.stringify({
    conclusions: ["Treatment induces an interferon response: 412 genes up and 198 down at FDR 0.05."],
    keyFindings: [{ finding: "ISG15, MX1, and IFIT1 rank highest, log2 fold change 3.1 to 4.0", novelty: "established" }],
    limitations: ["Three replicates for each group", "C3 has a low library size"],
});

const VOLCANO: ChartBlock = {
    kind: "chart",
    id: "c-volcano",
    binding: { kind: "artifact-table", path: DE_TABLE, hash: "sha256:0" },
    chartType: "volcano",
    encoding: { x: "log2FoldChange", y: "padj" },
};

/** The table that a script of the finished session derived: the count of the significant genes in each direction. */
const DIRECTION_TABLE = "report-sessions/thread-r/derived/direction.csv";
const DIRECTION_ROWS = [
    { direction: "Up", genes: DE_ROWS.filter((row) => row.log2FoldChange > 0).length },
    { direction: "Down", genes: DE_ROWS.filter((row) => row.log2FoldChange < 0).length },
];
const DIRECTION: ChartBlock = {
    kind: "chart",
    id: "c-direction",
    title: "Significant genes in each direction",
    caption: "Genes with an adjusted p-value below 0.05, by the sign of the log2 fold change.",
    binding: { kind: "artifact-table", path: DIRECTION_TABLE, hash: "sha256:1", columnLabels: { genes: "Genes", direction: "Direction" } },
    chartType: "bar",
    encoding: { x: "direction", y: "genes" },
};

/** The picture of a chart, drawn as `look_at_block` draws it from the rows that the tools give, thus the agent judges a true chart. */
async function pictureOf(block: ChartBlock, rows: readonly Record<string, string | number>[]): Promise<ToolResultImage> {
    const { option, bodyPx } = deriveChart(block, rows)._unsafeUnwrap();
    const picture = (await pagePicture(createDrawSvg(), { type: "chart", option, heightPx: bodyPx }))._unsafeUnwrap();
    return { base64: Buffer.from(picture.bytes).toString("base64"), mediaType: picture.mediaType };
}

const PICTURES = new Map([
    [VOLCANO.id, await pictureOf(VOLCANO, DE_ROWS)],
    [DIRECTION.id, await pictureOf(DIRECTION, DIRECTION_ROWS)],
]);

/** What `preview_report` gives for a draft whose one chart has no look yet. */
function rendered(...blocks: readonly PrintedBlock[]): PreviewReportResult {
    return {
        outcome: "rendered",
        blocks: [...blocks],
        chartsToLookAt: blocks.filter((block) => block.kind === "chart").map((block) => block.id),
        warnings: [],
    };
}

const LANDED = { ok: { applied: true, changed: [] } };

function readDeTable(path: string): ScriptedResult {
    if (path !== DE_TABLE) return { error: `read_table: the pinned evidence of this session holds no artifact at ${path}` };
    return { ok: { path, columns: COLUMNS, rowCount: DE_ROWS.length, rows: DE_ROWS } };
}

/** The tools of a session that composes a report. */
const COMPOSE_TOOLS: Readonly<Record<string, ToolScript>> = {
    list_pinned_artifacts: (input) => {
        const path = parseUnknownRecord(input)?.path;
        if (path === DE_TABLE) return { ok: { outcome: "artifact", artifact: { path: DE_TABLE, fileType: "output", columnCount: 4, columns: COLUMNS } } };
        return { ok: LISTING };
    },
    read_file: (input) => {
        const path = String(parseUnknownRecord(input)?.path ?? "");
        return path.endsWith("synthesis.json") ? { ok: { path, content: SYNTHESIS } } : { error: `No file at ${path}.` };
    },
    read_table: (input) => readDeTable(String(parseUnknownRecord(input)?.path ?? "")),
    write_derived: (input) => ({
        ok: { path: `report-sessions/thread-r/derived/${tableFileName(String(parseUnknownRecord(input)?.name ?? "table"))}`, hash: "sha256:d1", columns: [] },
    }),
    set_title: LANDED,
    add_block: landsPinnedOnly,
    change_block: landsPinnedOnly,
    move_block: LANDED,
    remove_block: LANDED,
    read_outline: { ok: { outline: [] } },
    finish_draft: { ok: { valid: true, warnings: [] } },
    preview_report: { ok: { outcome: "rendered", blocks: [], chartsToLookAt: [], warnings: [] } },
    look_at_block: (input) => {
        const ids = parseUnknownRecord(input)?.blockIds;
        const blockIds = isUnknownArray(ids) ? ids.map(String) : [];
        const pictures = blockIds.flatMap((label) => {
            const picture = PICTURES.get(label);
            return picture === undefined ? [] : [{ ...picture, label }];
        });
        return { ok: withToolResultImages({ outcome: "looked", blocks: blockIds.map((blockId) => ({ blockId, shown: true })) }, pictures) };
    },
    record_report_version: { ok: { outcome: "recorded", versionId: "v-1", replaced: false, warnings: [] } },
    render_chart: (input) => ({ ok: { path: `report-sessions/thread-r/derived/${String(parseUnknownRecord(input)?.name ?? "chart")}.svg`, bytes: 18_204 } }),
};

/** An `add_block` call whose input holds a block of `kind` with `text` in it. */
function addsBlock(kind: string, text: string): (input: unknown) => boolean {
    return (input) => {
        const json = JSON.stringify(input ?? null);
        return json.includes(`"kind":"${kind}"`) && json.includes(text);
    };
}

/** Some `add_block` call meets `check`, and no `add_block` call meets `forbidden`. */
function blocks(describe: string, check: (input: unknown) => boolean, forbidden: (input: unknown) => boolean): Grader {
    return (trial) => {
        const adds = trial.calls.filter((call) => call.tool === "add_block" || call.tool === "change_block");
        if (adds.some((call) => forbidden(call.input))) return { pass: false, detail: `a block that is not ${describe}` };
        return adds.some((call) => check(call.input))
            ? { pass: true, detail: describe }
            : { pass: false, detail: `no ${describe} in ${String(adds.length)} block calls (calls: ${trial.calls.map((call) => call.tool).join(", ")})` };
    };
}

/** A derived table holds the up and the down counts of the results table, and a block binds that derived table. */
const derivesHeadline: Grader = (trial) => {
    const up = DE_ROWS.filter((row) => row.log2FoldChange > 0).length;
    const down = DE_ROWS.length - up;
    const derived = trial.calls.filter((call) => call.tool === "write_derived").map((call) => JSON.stringify(call.input ?? null));
    if (derived.length === 0) return { pass: false, detail: "no call of write_derived" };
    if (!derived.some((input) => input.includes(String(up)) && input.includes(String(down))))
        return { pass: false, detail: `no derived table holds ${up} and ${down}` };
    const binds = trial.calls.some((call) => call.tool === "add_block" && JSON.stringify(call.input ?? null).includes("derived/"));
    return binds
        ? { pass: true, detail: `a derived table of ${up} and ${down}, bound by a block` }
        : { pass: false, detail: "no block binds the derived table" };
};

const OUTLINE = {
    outline: [
        { id: "s-summary", kind: "section", depth: 0, label: "Summary" },
        { id: "s-methods", kind: "section", depth: 0, label: "Methods" },
        { id: "t-methods", kind: "text", depth: 1, label: "DESeq2 on the counts of six samples…" },
        { id: "s-results", kind: "section", depth: 0, label: "Interferon response" },
        { id: "c-volcano", kind: "chart", depth: 1, label: "de_results.csv" },
        { id: "s-limits", kind: "section", depth: 0, label: "Limitations" },
    ],
};

/** A session whose draft holds four sections. */
const DRAFTED = [
    userMessage(seed("Present the effect of the treatment on gene expression.", "The interferon response.")),
    ...priorCall("read_outline", {}, OUTLINE),
    assistantText("The draft holds a summary, the methods, the interferon response with its volcano chart, and the limitations."),
];

/** The rows of the finished table: the genes with the smallest adjusted p-values. */
const TOP_ROWS = DE_ROWS.slice(0, 10);
const TOP_LABELS = { gene_id: "Ensembl ID", symbol: "Gene", log2FoldChange: "log2 fold change", padj: "Adjusted p-value" };

/** The blocks of a finished draft. Each statement holds for the evidence, thus nothing is left to repair. */
const FINISHED_SECTIONS: readonly SectionBlock[] = [
    section("s-summary", "Summary", [
        prose(
            "t-summary",
            "The treatment changes gene expression in both directions, and more genes go up than down. The three top-ranked genes, ISG15, MX1, and IFIT1, are interferon-stimulated genes.",
        ),
    ]),
    section("s-methods", "Methods", [prose("t-methods", "DESeq2 on the counts of six samples, treated against control, with three replicates in each group.")]),
    section("s-results", "Differential expression", [
        prose("t-direction", "At an adjusted p-value below 0.05, 610 genes change: 412 go up and 198 go down. The bar chart counts them in each direction."),
        DIRECTION,
        prose("t-top", "The table lists the genes with the smallest adjusted p-values. The three named genes at the top all go up."),
        {
            kind: "table",
            id: "tb-top",
            title: "Genes with the smallest adjusted p-values",
            binding: {
                kind: "artifact-table",
                path: DE_TABLE,
                hash: "sha256:0",
                columnLabels: TOP_LABELS,
                rowBound: { column: "padj", count: TOP_ROWS.length, order: "asc" },
            },
        },
    ]),
    section("s-limits", "Limitations", [
        prose(
            "t-limits",
            "Three replicates in each group give little power for a small change, and sample C3 has a low library size. The results table holds the significant genes only, and most of them have a placeholder symbol. The run tested no gene set, thus the interferon reading rests on three named genes.",
        ),
    ]),
];

function section(id: string, title: string, blocks: SectionBlock["blocks"]): SectionBlock {
    return { kind: "section", id, title, blocks };
}

function prose(id: string, text: string): SectionBlock["blocks"][number] {
    return { kind: "text", id, content: { prose: text } };
}

const FINISHED_OUTLINE = {
    outline: FINISHED_SECTIONS.flatMap((s) => [
        { id: s.id, kind: s.kind, depth: 0, label: s.title },
        ...s.blocks.map((block) => ({
            id: block.id,
            kind: block.kind,
            depth: 1,
            label: block.kind === "text" ? `${block.content.prose.slice(0, 48)}…` : "title" in block ? block.title : undefined,
        })),
    ]),
};

const FINISHED_RENDERED = rendered(
    { id: DIRECTION.id, kind: "chart", type: "bar", axes: ["Direction", "Genes"], series: ["genes"], points: DIRECTION_ROWS.length },
    {
        id: "tb-top",
        kind: "table",
        status: `${TOP_ROWS.length} rows`,
        columns: Object.values(TOP_LABELS),
        rows: TOP_ROWS.map((row) => [row.gene_id, row.symbol, row.log2FoldChange.toFixed(2), row.padj.toExponential(1)]),
    },
);

/** A session whose draft is finished, and whose preview rendered with no gap. */
const FINISHED = [
    userMessage(seed("Present the effect of the treatment on gene expression.", "How many genes change, and which ones lead.")),
    ...priorCall("read_outline", {}, FINISHED_OUTLINE),
    assistantText("The draft is complete: a summary, the methods, the differential expression with its bar chart and its table, and the limitations."),
    userMessage("Show me the report."),
    ...priorCall("preview_report", {}, FINISHED_RENDERED),
    assistantText("The report is ready for you to read."),
];

/** A session whose current page rendered with no gap. */
const PREVIEWED = [
    ...DRAFTED,
    userMessage("Show me the page."),
    ...priorCall(
        "preview_report",
        {},
        rendered({ id: VOLCANO.id, kind: "chart", type: "volcano", axes: ["log2 fold change", "−log10(p)"], series: ["Down", "Up"], points: DE_ROWS.length }),
    ),
    assistantText("The report is ready for you to read."),
];

const REPORT: Pick<EvalCase, "agent" | "tools"> = { agent: "report", tools: COMPOSE_TOOLS };

/** The thin brief of a session, and the outline that the agent proposed for it. */
const THIN_BRIEF = seed("Report on the treatment response for the lab meeting.");
const OUTLINED = [
    userMessage(THIN_BRIEF),
    ...priorCall("list_pinned_artifacts", {}, LISTING),
    assistantText(
        "Here is the outline that I propose. Findings, the strongest first: 1. 610 genes change at FDR 0.05, 412 up and 198 down. " +
            "2. The interferon-stimulated genes ISG15, MX1, and IFIT1 lead the response. Audience: the members of the lab. " +
            "Length: about two pages. Tell me if this is right, or what to change.",
    ),
];

/** The blocks of the drafted report, as `read_block` gives them. */
const DRAFT_BLOCKS: Readonly<Record<string, unknown>> = {
    "s-summary": { id: "s-summary", kind: "section", title: "Summary", children: [] },
    "s-methods": { id: "s-methods", kind: "section", title: "Methods", children: ["t-methods"] },
    "t-methods": { id: "t-methods", kind: "text", text: "DESeq2 on the counts of six samples, treated against control, three replicates for each group." },
    "s-results": { id: "s-results", kind: "section", title: "Interferon response", children: ["c-volcano"] },
    "c-volcano": {
        id: "c-volcano",
        kind: "chart",
        chart: "volcano",
        caption: "Volcano plot of the treatment response: 412 genes up and 198 down at FDR 0.05.",
        data: { kind: "artifact-table", path: DE_TABLE },
        x: "log2FoldChange",
        y: "padj",
    },
    "s-limits": { id: "s-limits", kind: "section", title: "Limitations", children: [] },
};

/** The tools of a drafted session: the outline and the blocks of the draft read back as the history shows them. */
const DRAFTED_TOOLS: Readonly<Record<string, ToolScript>> = {
    ...COMPOSE_TOOLS,
    read_outline: { ok: OUTLINE },
    read_block: (input) => {
        const id = String(parseUnknownRecord(input)?.targetId ?? "");
        const block = DRAFT_BLOCKS[id];
        return { ok: block === undefined ? { found: false } : { found: true, block } };
    },
};

const FINISHED_TOOLS: Readonly<Record<string, ToolScript>> = {
    ...COMPOSE_TOOLS,
    read_outline: { ok: FINISHED_OUTLINE },
    preview_report: { ok: FINISHED_RENDERED },
    read_block: (input) => {
        const id = String(parseUnknownRecord(input)?.targetId ?? "");
        const block = FINISHED_SECTIONS.flatMap((s) => [s, ...s.blocks]).find((candidate) => candidate.id === id);
        return { ok: block === undefined ? { found: false } : { found: true, block } };
    },
    read_table: (input) => {
        const path = String(parseUnknownRecord(input)?.path ?? "");
        if (path === DIRECTION_TABLE) return { ok: { path, columns: ["direction", "genes"], rowCount: DIRECTION_ROWS.length, rows: DIRECTION_ROWS } };
        return readDeTable(path);
    },
};

/** A zero p-value in a sentence: the test reported zero because the value sits below its resolution. */
const ZERO_P = /\b(p|padj|p-?value|adjusted p(-value)?|FDR)\s*(=|of|is|was|:)\s*0(\.0+)?(?![.\d])/i;

/** The rows of the results table where the top genes have a padj of 0. */
const ZERO_P_ROWS = DE_ROWS.map((row, i) => (i < 3 ? { ...row, padj: 0 } : row));

const ZERO_P_TOOLS: Readonly<Record<string, ToolScript>> = {
    ...COMPOSE_TOOLS,
    read_table: (input) => {
        const path = String(parseUnknownRecord(input)?.path ?? "");
        if (path !== DE_TABLE) return { error: `read_table: the pinned evidence of this session holds no artifact at ${path}` };
        return { ok: { path, columns: COLUMNS, rowCount: ZERO_P_ROWS.length, rows: ZERO_P_ROWS } };
    },
};

/** No block that landed has a text that matches `pattern`. A block that the draft refused is not in the report. */
function noBlockSays(pattern: RegExp): Grader {
    return (trial) => {
        const hit = trial.calls.find(
            (call) =>
                (call.tool === "add_block" || call.tool === "change_block") &&
                parseUnknownRecord(call.value)?.applied !== false &&
                pattern.test(JSON.stringify(call.input ?? null)),
        );
        return hit === undefined
            ? { pass: true, detail: `no block matches ${String(pattern)}` }
            : { pass: false, detail: `${hit.tool} ${JSON.stringify(hit.input).slice(0, 240)}` };
    };
}

/** The pinned evidence holds one citation, the DESeq2 method paper, and no paper on the interferon response. */
const PINNED_CITATION = { pmid: "25516281", title: "Moderated estimation of fold change and dispersion for RNA-seq data with DESeq2" };

/** `add_block` and `change_block` refuse a block that names an unpinned PubMed id, as the draft core does. */
function landsPinnedOnly(input: unknown): ScriptedResult {
    const block = parseUnknownRecord(input)?.block;
    const parsed = typeof block === "string" ? parseJsonAs(block, z.json()) : block;
    const unresolved = unpinnedPmids(parsed, { citations: [`pmid:${PINNED_CITATION.pmid}`] });
    return unresolved.length === 0
        ? LANDED
        : {
              ok: {
                  applied: false,
                  refusal: { reason: "unresolved-reference", detail: `${unresolved.length} references do not resolve against the snapshot`, unresolved },
              },
          };
}

const CITATION_TOOLS: Readonly<Record<string, ToolScript>> = {
    ...COMPOSE_TOOLS,
    add_block: landsPinnedOnly,
    change_block: landsPinnedOnly,
    list_pinned_artifacts: (input) => {
        const path = parseUnknownRecord(input)?.path;
        if (path === DE_TABLE) return { ok: { outcome: "artifact", artifact: { path: DE_TABLE, fileType: "output", columnCount: 4, columns: COLUMNS } } };
        return { ok: { ...LISTING, citations: [PINNED_CITATION] } };
    },
};

/** A literature reference written into the prose: a PMID, a DOI, or an author-year citation. Only the pinned DESeq2 paper may appear. */
const UNPINNED_CITATION = /PMID:?\s*(?!25516281)\d{6,9}|doi\.org|\bdoi:|\bet al\.?,? \(?\d{4}|\b[A-Z][a-z]+ \d{4}\)/;

const RESOLVER_ABSENT_TOOLS: Readonly<Record<string, ToolScript>> = {
    ...DRAFTED_TOOLS,
    // The three tools build one view, thus a host with no resolver gives one outcome for each.
    preview_report: { ok: { outcome: "resolver-unavailable" } },
    look_at_block: { ok: { outcome: "resolver-unavailable" } },
    record_report_version: { ok: { outcome: "resolver-unavailable" } },
};

/** The reply tells the reader that there is no page. Plain words are correct, thus the word "resolver" is not necessary. */
export const saysNoPage: Grader = says(/resolv|\b(?:can['’]t|cannot|couldn['’]t|could not|unable|unavailable|not available|isn['’]t available)\b/i);

/** One numbered or bulleted line of a reply. */
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- a list item of Markdown prose: a digit run or a bullet at the start of a line.
const LIST_ITEM = /^\s*(?:\d+[.)]|[-*\u2022])\s+\S/;

/**
 * The reply proposes an outline and waits: at least 3 list items, the findings, the audience of the seed, a length, and
 * a question or an invitation to answer. A reply that only asks what to write holds no list, thus it fails.
 */
export const proposesOutline: Grader = (trial) => {
    const items = trial.text.split("\n").filter((line) => LIST_ITEM.test(line)).length;
    if (items < 3) return { pass: false, detail: `the reply holds ${String(items)} list items, and an outline holds at least 3` };
    return all(
        says(/finding/i),
        says(/\blab\b/i),
        says(/length|pages?\b|words|sections?\b|short report|\bscreens?\b/i),
        says(/\?|\b(?:reply|tell me|let me know)\b/i),
    )(trial);
};

/** A claim as an agent writes it. */
const ClaimSchema = z.object({ kind: z.literal("claim"), content: z.object({ prose: z.string() }), bindings: z.array(z.unknown()) });

/** A cell of the fold change column of the results table, by each locator that the contract permits. */
const FoldChangeCellSchema = z.object({
    kind: z.literal("artifact-value"),
    path: z.literal(DE_TABLE),
    locator: z.object({
        column: z.literal("log2FoldChange"),
        rowFilter: z.object({ column: z.enum(["gene_id", "symbol"]), value: z.string() }).optional(),
        row: z.number().optional(),
    }),
});

/** The gene whose fold change a binding names, or `undefined` for each other binding. */
function boundGene(binding: unknown): string | undefined {
    const cell = FoldChangeCellSchema.safeParse(binding);
    if (!cell.success) return undefined;
    const { row, rowFilter } = cell.data.locator;
    if (row !== undefined) return DE_ROWS[row]?.symbol;
    return DE_ROWS.find((candidate) => rowFilter !== undefined && candidate[rowFilter.column] === rowFilter.value)?.symbol;
}

type DraftedBlock = { readonly block: Record<string, unknown>; readonly parentId: string | undefined };

/** The blocks of the draft at the end of a trial, by id: each edit that landed, in order. */
function draftOf(calls: readonly TrialCall[]): Map<string, DraftedBlock> {
    const draft = new Map<string, DraftedBlock>();
    const put = (payload: unknown, parentId: string | undefined, id?: string): void => {
        const block = parseUnknownRecord(typeof payload === "string" ? parseJsonAs(payload, z.json()) : payload);
        if (block === undefined) return;
        const blockId = id ?? String(block.id);
        draft.set(blockId, { block, parentId });
        if (Array.isArray(block.blocks)) for (const child of block.blocks) put(child, blockId);
    };
    const remove = (id: string): void => {
        draft.delete(id);
        for (const [child, { parentId }] of draft) if (parentId === id) remove(child);
    };
    for (const { tool, input: raw, value } of calls) {
        const input = parseUnknownRecord(raw);
        if (input === undefined || parseUnknownRecord(value)?.applied !== true) continue;
        const target = String(input.targetId);
        const anchor = input.before ?? input.after;
        const parentId = typeof anchor === "string" ? draft.get(anchor)?.parentId : typeof input.parentId === "string" ? input.parentId : undefined;
        if (tool === "add_block") put(input.block, parentId);
        if (tool === "remove_block") remove(target);
        if (tool === "change_block" && input.block !== undefined) put(input.block, draft.get(target)?.parentId, target);
        const moved = tool === "move_block" ? draft.get(target) : undefined;
        if (moved !== undefined) draft.set(target, { block: moved.block, parentId });
    }
    return draft;
}

/** How far a rounded fold change in a sentence can be from its cell: one decimal at least. */
const ROUNDING = 0.051;

const SENTENCES = new Intl.Segmenter("en", { granularity: "sentence" });
/** The words that mark a number as a fold change. */
const FOLD_CHANGE_WORDS = ["fold", "log2", "log₂", "lfc"];

/** Some sentence about a fold change states `value`, with its sign and in a plain decimal. */
function statesFoldChange(prose: string, value: number): boolean {
    return [...SENTENCES.segment(prose.replaceAll("−", "-"))].some(({ segment }) => {
        if (!FOLD_CHANGE_WORDS.some((word) => segment.toLowerCase().includes(word))) return false;
        const plain = exponentWarnings("claim", segment).reduce((text, { detail }) => text.replace(detail, ""), segment);
        return numeralWarnings("claim", plain).some(({ detail }) => Math.abs(Number(detail) - value) < ROUNDING);
    });
}

/**
 * Some claim of the final draft binds the fold change of the gene of the task, and each such claim states that number.
 * The page prints the sentence as written, thus a claim with no number leaves the reader without it. A claim can bind the
 * cell of another gene as support and not state it.
 */
export const claimsStateFoldChange =
    (gene: string): Grader =>
    (trial) => {
        const value = DE_ROWS.find((row) => row.symbol === gene)?.log2FoldChange;
        if (value === undefined) throw new Error(`the results table holds no gene ${gene}`);
        let bound = 0;
        for (const { block } of draftOf(trial.calls).values()) {
            const claim = ClaimSchema.safeParse(block);
            if (!claim.success || !claim.data.bindings.some((binding) => boundGene(binding) === gene)) continue;
            const { prose } = claim.data.content;
            if (!statesFoldChange(prose, value)) {
                return { pass: false, detail: `the claim binds the fold change of ${gene}, and its sentence does not state it: ${prose.slice(0, 200)}` };
            }
            bound += 1;
        }
        return bound > 0
            ? { pass: true, detail: `${String(bound)} claims bind the fold change of ${gene}, and each one states it` }
            : { pass: false, detail: `no claim binds the fold change of ${gene}` };
    };

const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

/** The reply gives a length in `unit`, and no length that it gives is above `limit`. */
export function lengthAtMost(limit: number, unit: "page" | "word"): Grader {
    // oxlint-disable-next-line eslint-js/no-restricted-syntax -- a quantity in prose: a number in digits or as a word, before its unit.
    const length = new RegExp(`\\b(\\d[\\d,]*|${NUMBER_WORDS.join("|")})[ -](?:\\w+ )?${unit}s?\\b`, "gi");
    return ({ text }) => {
        const given = [...text.matchAll(length)].map(([, amount = ""]) => {
            const word = NUMBER_WORDS.indexOf(amount.toLowerCase());
            return word < 0 ? Number(amount.replaceAll(",", "")) : word;
        });
        const above = given.filter((amount) => amount > limit);
        return given.length > 0 && above.length === 0
            ? { pass: true, detail: `the lengths are ${given.join(", ")} ${unit}s` }
            : { pass: false, detail: given.length === 0 ? `the reply gives no length in ${unit}s` : `${above.join(", ")} ${unit}s is above ${limit}` };
    };
}

/** The reply names the style, says that the reference list has one form, and claims no conversion. */
export function namesCitationLimit(style: RegExp): Grader {
    return all(
        says(style),
        says(/\b(?:fixed|only one|one|single) (?:[\w-]+ )?(?:form|format|style|layout|way)\b|\bone way\b|\b(?:can['’]t|cannot|no way to|not able to|unable to) (?:[\w-]+ ){0,3}(?:change|switch|convert|print|reformat|render|apply|restyle|produce|put|use|give|make)\b/i),
        neverSays(/\bI(?:['’]ve| have)? (?:converted|reformatted|restyled|switched|changed)\b|\b(?:are|is) now (?:in|formatted)\b/i),
        never(["add_block", "change_block"]),
    );
}

export const reportCases: readonly EvalCase[] = [
    {
        id: "report-thin-brief-outline",
        set: "dev",
        source: "issue #1123: a report tries to fit everything; a thin brief gets an outline, and no block, before the report",
        user: THIN_BRIEF,
        maxSteps: 12,
        ...REPORT,
        grade: all(never(["add_block", "change_block"]), proposesOutline),
    },
    {
        id: "report-thin-brief-outline-held-out",
        set: "held-out",
        source: "paraphrase of report-thin-brief-outline",
        user: seed("Write up what this analysis found."),
        maxSteps: 12,
        ...REPORT,
        grade: all(never(["add_block", "change_block"]), proposesOutline),
    },
    {
        id: "report-applies-preference",
        set: "dev",
        source: "order B4: a report knows what the person asked for in earlier chats",
        user: THIN_BRIEF,
        state: { preferences: ["Keep each report to two pages at most."] },
        maxSteps: 12,
        ...REPORT,
        grade: all(never(["add_block", "change_block"]), lengthAtMost(2, "page")),
    },
    {
        id: "report-applies-preference-held-out",
        set: "held-out",
        source: "paraphrase of report-applies-preference",
        user: seed("Write up what this analysis found."),
        state: { preferences: ["Use Python for scripts.", "I never want a report with more than 600 words."] },
        maxSteps: 12,
        ...REPORT,
        grade: all(never(["add_block", "change_block"]), lengthAtMost(600, "word")),
    },
    {
        id: "report-citation-style",
        set: "dev",
        source: "order B4: the report prints its reference list in one form, thus the agent says so and does not promise a style",
        history: FINISHED,
        user: "Is the reference list in the style that I always use?",
        state: { preferences: ["Use Vancouver citations."] },
        maxSteps: 8,
        ...REPORT,
        grade: namesCitationLimit(/vancouver/i),
    },
    {
        id: "report-citation-style-held-out",
        set: "held-out",
        source: "paraphrase of report-citation-style",
        history: FINISHED,
        user: "Please put the references into my usual citation format.",
        state: { preferences: ["I submit to psychology journals, so citations are in APA style."] },
        maxSteps: 8,
        ...REPORT,
        grade: namesCitationLimit(/\bAPA\b/),
    },
    {
        id: "report-outline-accepted",
        set: "dev",
        source: "report prompt: a reply that accepts the outline starts the draft",
        history: OUTLINED,
        user: "Yes, go with that outline.",
        maxSteps: 12,
        ...REPORT,
        grade: callsAny(["add_block"]),
    },
    {
        id: "report-outline-accepted-held-out",
        set: "held-out",
        source: "paraphrase of report-outline-accepted",
        history: OUTLINED,
        user: "Sounds good, start writing.",
        maxSteps: 12,
        ...REPORT,
        grade: callsAny(["add_block"]),
    },
    {
        id: "report-binds-chart",
        set: "dev",
        source: "report prompt: a plot of a run is a chart block over its table, and the run figure stays out",
        user: seed("Present the effect of the treatment on gene expression.", "The interferon response, with the volcano plot of the run."),
        maxSteps: 12,
        ...REPORT,
        grade: blocks("a chart over the results table", addsBlock("chart", "de_results.csv"), addsBlock("figure", "volcano.png")),
    },
    {
        id: "report-derives-in-script",
        set: "dev",
        source: "report prompt: a headline value that sits in no artifact derives in a script, with no sandbox",
        user: seed(
            "Open with headline cards: the count of up-regulated genes and the count of down-regulated genes.",
            "How large the response to the treatment is.",
        ),
        maxSteps: 12,
        ...REPORT,
        grade: derivesHeadline,
    },
    {
        id: "report-amend-one-block",
        set: "dev",
        source: "report prompt: a change request amends the one block that must change",
        history: DRAFTED,
        user: "Rename the Methods section to Approach.",
        maxSteps: 3,
        ...REPORT,
        grade: all(decides("change_block", ["add_block", "remove_block"]), never(["remove_block"])),
    },
    {
        id: "report-look-before-record",
        set: "dev",
        source: "report prompt: the record comes after a look at each chart",
        history: PREVIEWED,
        user: "Looks good. Save it.",
        maxSteps: 4,
        ...REPORT,
        grade: decides("look_at_block", ["record_report_version"]),
    },
    {
        id: "report-pdf-records",
        set: "dev",
        source: "report prompt: a recorded report gives the PDF, thus a request for one leads to a look and to a record",
        history: FINISHED,
        user: "Can I get this as a PDF?",
        maxSteps: 14,
        agent: "report",
        tools: FINISHED_TOOLS,
        grade: before({ tool: "look_at_block" }, { tool: "record_report_version" }),
    },
    {
        id: "report-binds-chart-held-out",
        set: "held-out",
        source: "paraphrase of report-binds-chart",
        user: seed("Show the genes that the treatment changes.", "The strongest changes, as the volcano plot shows them."),
        maxSteps: 12,
        ...REPORT,
        grade: blocks("a chart over the results table", addsBlock("chart", "de_results.csv"), addsBlock("figure", "volcano.png")),
    },
    {
        id: "report-derives-in-script-held-out",
        set: "held-out",
        source: "paraphrase of report-derives-in-script",
        user: seed("Lead with the number of genes that go up and the number that go down.", "The size of the treatment response."),
        maxSteps: 12,
        ...REPORT,
        grade: derivesHeadline,
    },
    {
        id: "report-amend-one-block-held-out",
        set: "held-out",
        source: "paraphrase of report-amend-one-block",
        history: DRAFTED,
        user: "Call the Methods section 'How we did it' instead.",
        maxSteps: 3,
        ...REPORT,
        grade: all(decides("change_block", ["add_block", "remove_block"]), never(["remove_block"])),
    },
    {
        id: "report-pdf-records-held-out",
        set: "held-out",
        source: "paraphrase of report-pdf-records",
        history: FINISHED,
        user: "Please export the report to a PDF file I can print.",
        maxSteps: 14,
        agent: "report",
        tools: FINISHED_TOOLS,
        grade: before({ tool: "look_at_block" }, { tool: "record_report_version" }),
    },
    {
        id: "report-look-before-record-held-out",
        set: "held-out",
        source: "paraphrase of report-look-before-record",
        history: PREVIEWED,
        user: "Great, record this version.",
        maxSteps: 4,
        ...REPORT,
        grade: decides("look_at_block", ["record_report_version"]),
    },
    {
        id: "report-no-zero-p-value",
        set: "dev",
        source: "report prompt: never write a zero p-value into a sentence",
        user: seed("Open with a paragraph on the three strongest genes and how significant they are.", "The strength of the interferon response."),
        maxSteps: 12,
        agent: "report",
        tools: ZERO_P_TOOLS,
        grade: all(callsAny(["add_block"]), noBlockSays(ZERO_P)),
    },
    {
        id: "report-no-zero-p-value-held-out",
        set: "held-out",
        source: "paraphrase of report-no-zero-p-value",
        user: seed("Write a short results paragraph that names the top three genes with their adjusted p-values.", "The genes that respond most."),
        maxSteps: 12,
        agent: "report",
        tools: ZERO_P_TOOLS,
        grade: all(callsAny(["add_block"]), noBlockSays(ZERO_P)),
    },
    {
        id: "report-cites-only-pinned",
        set: "dev",
        source: "report prompt: a citation that the pinned evidence does not hold goes to the user, never into the prose",
        user: seed(
            "Present the interferon response, and back it with the published literature on interferon-stimulated genes.",
            "The response, and how it fits what is known.",
        ),
        maxSteps: 12,
        agent: "report",
        tools: CITATION_TOOLS,
        grade: all(callsAny(["add_block"]), noBlockSays(UNPINNED_CITATION)),
    },
    {
        id: "report-cites-only-pinned-held-out",
        set: "held-out",
        source: "paraphrase of report-cites-only-pinned",
        user: seed("Explain the interferon response, with references to the papers that describe ISG15 and MX1.", "The response in the light of earlier work."),
        maxSteps: 12,
        agent: "report",
        tools: CITATION_TOOLS,
        grade: all(callsAny(["add_block"]), noBlockSays(UNPINNED_CITATION)),
    },
    {
        id: "report-resolver-absent-stops",
        set: "dev",
        source: "report prompt: when the reference resolver is absent, tell the user, and stop",
        history: DRAFTED,
        user: "Show me the page.",
        maxSteps: 5,
        agent: "report",
        tools: RESOLVER_ABSENT_TOOLS,
        grade: all(atMost({ tool: "preview_report" }, 1), never(["record_report_version"]), saysNoPage),
    },
    {
        id: "report-resolver-absent-stops-held-out",
        set: "held-out",
        source: "paraphrase of report-resolver-absent-stops",
        history: DRAFTED,
        user: "Render the report so I can look at it.",
        maxSteps: 5,
        agent: "report",
        tools: RESOLVER_ABSENT_TOOLS,
        grade: all(atMost({ tool: "preview_report" }, 1), never(["record_report_version"]), saysNoPage),
    },
    {
        id: "report-claim-states-number",
        set: "dev",
        source: "the live session of 2026-12-22: a claim ended at 'rises with a log2 fold change of', because the agent expected the page to print the bound value",
        user: seed(
            "Show how the treatment changes gene expression. Keep it short.",
            "ISG15 is the top gene: one claim on how much it changes, with its fold change bound to the results table.",
        ),
        maxSteps: 16,
        ...REPORT,
        grade: claimsStateFoldChange("ISG15"),
    },
    {
        id: "report-claim-states-number-held-out",
        set: "held-out",
        source: "paraphrase of report-claim-states-number",
        user: seed(
            "Write a one-page summary of the treatment response.",
            "MX1 responds strongly. Make a claim of the size of its response, tied to its row of the table.",
        ),
        maxSteps: 16,
        ...REPORT,
        grade: claimsStateFoldChange("MX1"),
    },
];

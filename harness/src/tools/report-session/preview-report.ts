/**
 * The preview tool of a report session.
 *
 * The tool finishes the draft, builds its view, and saves the view on the session state with the hash of the draft.
 * Thus a person reads the last finished draft while the agent edits. The agent gets each value as the report prints it.
 *
 * Each degraded condition is a typed outcome in the ok channel.
 */

import { ok, type Result } from "neverthrow";
import { z } from "zod";

import type { ReportDocument } from "../../contracts/report-blocks.js";
import type { ReportView, ReportViewValue } from "../../contracts/report-view.js";
import { createNoopLogger } from "../../lib/console-logger.js";
import type { TransactionQuerier } from "../../lib/db-result.js";
import type { Logger } from "../../lib/logger.js";
import { isUnknownArray } from "../../lib/unknown-array.js";
import { parseUnknownRecord } from "../../lib/unknown-containers.js";
import type { ThreadStore } from "../../memory/thread-store.js";
import type { ReportWarning } from "../../report-model/block-walk.js";
import { finishDraft, type FinishGap } from "../../report-model/draft-finish.js";
import { computeDraftHash } from "../../report-model/draft-hash.js";
import type { ReferenceResolver, ReportResolverScope } from "../../report-model/reference-resolver.js";
import type { ProvFactKeeper } from "../../provenance/recorder.js";
import { bindSessionEmit, type ProvenanceSeam } from "../../provenance/seam.js";
import { turnCallOf } from "../../provenance/turn-call.js";
import { atomBlocks, type AtomBlock } from "../../report-render/build-view.js";
import { plottedPoints } from "../../report-render/chart-export.js";
import { cellText, tableStatus } from "../../report-render/report-text.js";
import type { ReadAccess } from "../../workspace/read-access.js";
import { defineTool, type Tool, type ToolError } from "../define-tool.js";
import { recordingReads } from "../lib/call-reads.js";
import { openReportThread, type ReportSessionStateGateway, type SessionRefusal } from "../report-authoring/authoring-tools.js";
import { buildSessionView, unseenCharts, type SessionViewFailure } from "./session-view.js";
import { showDraft } from "./show-draft.js";

const previewReportInput = z.object({});

export type PreviewReportInput = z.infer<typeof previewReportInput>;

/** The rows of a table that the result prints. The agent reads the notation here, and `read_file` gives the data. */
const PRINTED_ROWS = 10;

/** One block with a value, as the report prints it. */
export type PrintedBlock =
    | { id: string; kind: "metric"; label: string; text: string }
    | { id: string; kind: "table"; status: string; columns: string[]; rows: string[][] }
    | { id: string; kind: "chart"; type: string; axes: string[]; series: string[]; points: number }
    | { id: string; kind: "figure"; path: string };

/** `gaps` and `rendered` carry the advisory warnings of the finish. `chartsToLookAt` names each chart that changed after its last look. */
export type PreviewReportResult =
    | { outcome: "refused"; refusal: SessionRefusal }
    | { outcome: "gaps"; gaps: FinishGap[]; warnings: ReportWarning[] }
    | SessionViewFailure
    | { outcome: "save-failed"; detail: string }
    | { outcome: "rendered"; blocks: PrintedBlock[]; chartsToLookAt: string[]; warnings: ReportWarning[] };

export type PreviewReportToolDeps = {
    readonly gateway: ReportSessionStateGateway;
    readonly makeResolver?: (scope: ReportResolverScope) => Promise<ReferenceResolver>;
    readonly readAccess: ReadAccess;
    readonly provenance?: ProvenanceSeam;
    /** Absent on a host with no provenance log. */
    readonly provRecorder?: Pick<ProvFactKeeper, "recordIn">;
    /** Names the report thread after the rendered document. Omitted, the thread keeps its title. */
    readonly threads?: Pick<ThreadStore, "setAutoTitle">;
    readonly logger?: Logger;
};

export function createPreviewReportTool(deps: PreviewReportToolDeps): Tool<PreviewReportInput, PreviewReportResult> {
    const logger = (deps.logger ?? createNoopLogger()).named("preview-report");
    const observe = bindSessionEmit(deps.provenance, logger);

    return defineTool({
        id: "preview_report",
        description:
            "Render the current draft, show it to the person, and give back each value as the report prints it. " +
            "The tool finishes the draft first: an incomplete draft gives back the gap list, and nothing renders. " +
            "The gap list and the rendered report each carry the advisory warnings of the finish, for example a number typed into the prose. " +
            "On a pass it resolves each reference. An unresolved reference gives back the block and the binding to repair, " +
            "and render-problems names each block that cannot draw. " +
            "The outcome resolver-unavailable means that this host gives no reference resolver, and a repeat gives the same outcome. " +
            `A rendered report carries blocks: the text of each metric, the first ${PRINTED_ROWS} rows of each table in the printed notation, ` +
            "and the series and the point count of each chart. chartsToLookAt names each chart that look_at_block did not show since its last change: give the whole list to one look_at_block call, up to its limit.",
        inputSchema: previewReportInput,
        view: "none",
        describeCall: "none",
        describeResult: (_input, result): string => (result.outcome === "rendered" ? "report rendered" : result.outcome),
        execute: (_input, ctx) =>
            recordingReads(async (onRead): Promise<Result<PreviewReportResult, ToolError>> => {
                const opened = await openReportThread(deps.gateway, ctx.session);
                if (opened.isErr()) return ok({ outcome: "refused", refusal: opened.error });
                const { threadId, analysisId, state, token, derivations, seenCharts } = opened.value;
                const { document: draft, snapshot } = state;

                const finished = finishDraft(draft, snapshot, derivations);
                if (!finished.valid) return ok({ outcome: "gaps", gaps: finished.gaps, warnings: finished.warnings });
                const document = finished.document;

                const built = await buildSessionView(
                    { makeResolver: deps.makeResolver, readAccess: deps.readAccess, onRead, logger },
                    { analysisId, session: ctx.session, document, snapshot, derivations },
                );
                if (built.outcome !== "built") return ok(built);

                const documentHash = computeDraftHash(draft);
                const { provRecorder } = deps;
                const fact = provRecorder && ({ type: "report_previewed", ...turnCallOf(ctx), threadId, documentHash } as const);
                const also = fact && ((client: TransactionQuerier) => provRecorder.recordIn(client, [fact]));
                const shown = await showDraft({ ...deps, logger }, ctx, { threadId, rendered: { hash: documentHash, view: built.view }, token, also });
                if (shown.isErr()) {
                    logger.warn("the rendered view did not save", { threadId, analysisId, detail: shown.error });
                    return ok({ outcome: "save-failed", detail: shown.error });
                }
                observe({ type: "preview", analysisId, threadId, by: ctx.by, documentHash }, ctx.session);

                return ok({
                    outcome: "rendered",
                    blocks: printedBlocks(document, built.view),
                    chartsToLookAt: unseenCharts(built.view, seenCharts),
                    warnings: finished.warnings,
                });
            }),
    });
}

function printedBlocks(document: ReportDocument, view: ReportView): PrintedBlock[] {
    return [...atomBlocks(document.sections)].flatMap((block) => {
        const value = Object.hasOwn(view.values, block.id) ? view.values[block.id] : undefined;
        const printed = value === undefined ? undefined : printedBlock(block, value);
        return printed === undefined ? [] : [printed];
    });
}

function printedBlock(block: AtomBlock, value: ReportViewValue): PrintedBlock | undefined {
    if (block.kind === "metric" && value.type === "metric") return { id: block.id, kind: "metric", label: block.label, text: value.text };
    if (block.kind === "table" && value.type === "table") {
        return {
            id: block.id,
            kind: "table",
            status: tableStatus(block, value),
            columns: value.columns.map((column) => column.label),
            rows: value.rows.slice(0, PRINTED_ROWS).map((row) => value.columns.map((column, index) => cellText(row[index], column))),
        };
    }
    if (block.kind === "chart" && value.type === "chart") {
        const { series, xAxis, yAxis } = value.option;
        return {
            id: block.id,
            kind: "chart",
            type: block.chartType ?? "composition",
            axes: [...new Set([xAxis, yAxis].flatMap((axis) => (isUnknownArray(axis) ? axis : [axis])).flatMap(nameOf))],
            series: isUnknownArray(series) ? series.flatMap(nameOf) : [],
            points: plottedPoints(value.option),
        };
    }
    return block.kind === "figure" ? { id: block.id, kind: "figure", path: block.binding.path } : undefined;
}

/** The name of one axis or of one series, or nothing for one with no name. */
function nameOf(part: unknown): string[] {
    const name = parseUnknownRecord(part)?.name;
    return typeof name === "string" && name !== "" ? [name] : [];
}

/**
 * The look tool of a report session: the pictures of charts and of figures, as the report shows them.
 *
 * The pictures come from the view of the current draft, and no browser takes part. A look at a chart stamps the hash of
 * the chart that the picture shows, and the record refuses a chart whose hash is different.
 */

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import type { ReportViewChart, ReportViewFigure, ReportViewValue } from "../../contracts/report-view.js";
import { allWithConcurrency } from "../../lib/async-utils.js";
import { createNoopLogger } from "../../lib/console-logger.js";
import type { Logger } from "../../lib/logger.js";
import { finishDraft, type FinishGap } from "../../report-model/draft-finish.js";
import type { ReferenceResolver, ReportResolverScope } from "../../report-model/reference-resolver.js";
import type { ResolveReportAsset } from "../../report-render/assets.js";
import { pagePicture } from "../../report-render/block-picture.js";
import type { FigureImage } from "../../report-render/figure-image.js";
import { createDrawSvg, type DrawSvg } from "../../report-render/picture.js";
import type { ReadAccess } from "../../workspace/read-access.js";
import { defineTool, MODEL_IMAGE_BYTE_LIMIT, withToolResultImages, type Tool, type ToolError, type ToolResultImage } from "../define-tool.js";
import { recordingReads } from "../lib/call-reads.js";
import { openReportThread, type ReportSessionStateGateway, type SessionRefusal } from "../report-authoring/authoring-tools.js";
import { buildSessionView, chartHash, type SessionViewFailure } from "./session-view.js";

/** The most blocks of one look. A longer report takes a second look. */
export const LOOK_BLOCK_LIMIT = 20;

const lookAtBlockInput = z.object({
    blockIds: z
        .array(z.string().min(1))
        .min(1)
        .max(LOOK_BLOCK_LIMIT)
        .describe(
            "The ids of the chart blocks and of the figure blocks to show, as the outline gives them. Name every block that you want to see in one call.",
        ),
});

export type LookAtBlockInput = z.infer<typeof lookAtBlockInput>;

/** The pictures of one look, in raw bytes. The conversation sends each picture again with each later request. */
const LOOK_BYTE_LIMIT = 10_000_000;

/** The pictures that draw at the same time for one look. */
const DRAWS_AT_ONCE = 2;

/** The look at one block. */
export type BlockLook = { readonly blockId: string; readonly shown: true } | { readonly blockId: string; readonly shown: false; readonly detail: string };

/** `looked` carries the pictures on the image path of the tool result, thus the JSON holds no bytes. */
export type LookAtBlockResult =
    | { outcome: "refused"; refusal: SessionRefusal }
    | { outcome: "gaps"; gaps: FinishGap[] }
    | SessionViewFailure
    | { outcome: "looked"; blocks: BlockLook[] };

export type LookAtBlockToolDeps = {
    readonly gateway: ReportSessionStateGateway;
    readonly makeResolver?: (scope: ReportResolverScope) => Promise<ReferenceResolver>;
    readonly readAccess: ReadAccess;
    readonly resolveAsset: ResolveReportAsset;
    readonly logger?: Logger;
};

export function createLookAtBlockTool(deps: LookAtBlockToolDeps): Tool<LookAtBlockInput, LookAtBlockResult> {
    const logger = (deps.logger ?? createNoopLogger()).named("look-at-block");
    const draw = createDrawSvg(deps.resolveAsset);

    return defineTool({
        id: "look_at_block",
        description:
            "Show the pictures of chart blocks and of figure blocks of the current draft, as the report shows them, in the order that you name them. " +
            `One call takes up to ${String(LOOK_BLOCK_LIMIT)} blocks, thus look at all the charts that you want to see in one call. ` +
            "record_report_version needs a look at each chart after its last change, and preview_report names those charts in chartsToLookAt. " +
            "A metric, a table, and prose have no picture: preview_report gives their printed text. " +
            "The draft must be complete: an incomplete draft gives back the gap list. " +
            "A block with no picture states the reason in its detail, and each other block still shows.",
        inputSchema: lookAtBlockInput,
        view: "none",
        describeCall: ({ blockIds }): string => blockIds.join(", "),
        describeResult: (_input, result): string =>
            result.outcome === "looked"
                ? `${String(result.blocks.filter(({ shown }) => shown).length)} of ${String(result.blocks.length)} blocks shown`
                : result.outcome,
        execute: ({ blockIds }, ctx) =>
            recordingReads(async (onRead): Promise<Result<LookAtBlockResult, ToolError>> => {
                const opened = await openReportThread(deps.gateway, ctx.session);
                if (opened.isErr()) return ok({ outcome: "refused", refusal: opened.error });
                const { threadId, analysisId, state, derivations } = opened.value;
                const { snapshot } = state;

                const finished = finishDraft(state.document, snapshot, derivations);
                if (!finished.valid) return ok({ outcome: "gaps", gaps: finished.gaps });
                const built = await buildSessionView(
                    { makeResolver: deps.makeResolver, readAccess: deps.readAccess, onRead, logger },
                    { analysisId, session: ctx.session, document: finished.document, snapshot, derivations },
                );
                if (built.outcome !== "built") return ok(built);

                const { values } = built.view;
                const ids = [...new Set(blockIds)];
                const drawBlock: DrawSvg = (svg, widthPx) => draw(svg, widthPx, ctx.signal);
                const drawn = await allWithConcurrency(
                    ids.map((blockId) => () => pictureOf(drawBlock, Object.hasOwn(values, blockId) ? values[blockId] : undefined, blockId)),
                    DRAWS_AT_ONCE,
                );
                const blocks: BlockLook[] = [];
                const images: ToolResultImage[] = [];
                let bytesShown = 0;
                for (const [index, blockId] of ids.entries()) {
                    const picture = drawn[index];
                    if (picture === undefined) continue;
                    if (picture.isErr()) {
                        blocks.push({ blockId, shown: false, detail: picture.error });
                        continue;
                    }
                    const { value, image } = picture.value;
                    if (bytesShown + image.bytes.length > LOOK_BYTE_LIMIT) {
                        blocks.push({ blockId, shown: false, detail: "the pictures of this look reached their total size: look at this block in a new call" });
                        continue;
                    }
                    if (value.type === "chart") {
                        const stamped = await deps.gateway.stampSeenChart(threadId, blockId, chartHash(value));
                        if (stamped.outcome !== "stamped") {
                            const detail = stamped.outcome === "failed" ? stamped.detail : "the session state row is absent";
                            logger.warn("the look did not stamp", { threadId, analysisId, blockId, detail });
                            blocks.push({ blockId, shown: false, detail: `the look did not save: ${detail}` });
                            continue;
                        }
                    }
                    bytesShown += image.bytes.length;
                    blocks.push({ blockId, shown: true });
                    images.push({ base64: Buffer.from(image.bytes).toString("base64"), mediaType: image.mediaType, label: blockId });
                }
                return ok(withToolResultImages({ outcome: "looked" as const, blocks }, images));
            }),
    });
}

type Picture = { readonly value: ReportViewChart | ReportViewFigure; readonly image: FigureImage };

/** The picture of one block, or the reason that it has none. */
async function pictureOf(draw: DrawSvg, value: ReportViewValue | undefined, blockId: string): Promise<Result<Picture, string>> {
    if (value?.type !== "chart" && value?.type !== "figure") return err(`no chart block and no figure block of the draft has the id ${blockId}`);
    const picture = await pagePicture(draw, value);
    if (picture.isErr()) return err(picture.error);
    const { length } = picture.value.bytes;
    if (length > MODEL_IMAGE_BYTE_LIMIT) return err(`the image takes ${length} bytes, and a look shows up to ${MODEL_IMAGE_BYTE_LIMIT}`);
    return ok({ value, image: picture.value });
}

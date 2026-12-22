/**
 * The look tool of a report session: the picture of one chart or of one figure, as the report shows it.
 *
 * The picture comes from the view of the current draft, and no browser takes part. A look at a chart stamps the hash of
 * the chart that the picture shows, and the record refuses a chart whose hash is different.
 */

import { ok, type Result } from "neverthrow";
import { z } from "zod";

import { createNoopLogger } from "../../lib/console-logger.js";
import type { Logger } from "../../lib/logger.js";
import { finishDraft, type FinishGap } from "../../report-model/draft-finish.js";
import type { ReferenceResolver, ReportResolverScope } from "../../report-model/reference-resolver.js";
import type { ResolveReportAsset } from "../../report-render/assets.js";
import { pagePicture } from "../../report-render/block-picture.js";
import { createDrawSvg } from "../../report-render/picture.js";
import type { ReadAccess } from "../../workspace/read-access.js";
import { defineTool, withToolResultImages, type Tool, type ToolError } from "../define-tool.js";
import { openReportThread, type ReportSessionStateGateway, type SessionRefusal } from "../report-authoring/authoring-tools.js";
import { buildSessionView, chartHash, type SessionViewFailure } from "./session-view.js";

const lookAtBlockInput = z.object({
    blockId: z.string().min(1).describe("The id of a chart block or of a figure block, as the outline gives it."),
});

export type LookAtBlockInput = z.infer<typeof lookAtBlockInput>;

/** The largest image that a model provider takes, in raw bytes: 5 MB of base64 text. */
const MODEL_IMAGE_BYTE_LIMIT = 3_750_000;

/** `looked` carries its picture on the image path of the tool result, thus the JSON holds no bytes. */
export type LookAtBlockResult =
    | { outcome: "refused"; refusal: SessionRefusal }
    | { outcome: "gaps"; gaps: FinishGap[] }
    | SessionViewFailure
    | { outcome: "no-picture"; detail: string }
    | { outcome: "looked"; blockId: string };

export type LookAtBlockToolDeps = {
    readonly gateway: ReportSessionStateGateway;
    readonly makeResolver?: (scope: ReportResolverScope) => Promise<ReferenceResolver>;
    readonly readAccess: ReadAccess;
    /** The lookup of the picture library and of its fonts. Absent, the installation of the harness gives them. */
    readonly resolveAsset?: ResolveReportAsset;
    readonly logger?: Logger;
};

export function createLookAtBlockTool(deps: LookAtBlockToolDeps): Tool<LookAtBlockInput, LookAtBlockResult> {
    const logger = (deps.logger ?? createNoopLogger()).named("look-at-block");
    const draw = createDrawSvg(deps.resolveAsset);

    return defineTool({
        id: "look_at_block",
        description:
            "Show the picture of one chart block or of one figure block of the current draft, as the report shows it. " +
            "record_report_version needs a look at each chart after its last change, and preview_report names those charts in chartsToLookAt. " +
            "A metric, a table, and prose have no picture: preview_report gives their printed text. " +
            "The draft must be complete: an incomplete draft gives back the gap list. " +
            "The outcome no-picture gives the reason that the block has no picture.",
        inputSchema: lookAtBlockInput,
        view: "none",
        describeCall: ({ blockId }): string => blockId,
        describeResult: (_input, result): string => result.outcome,
        execute: async ({ blockId }, ctx): Promise<Result<LookAtBlockResult, ToolError>> => {
            const opened = await openReportThread(deps.gateway, ctx.session.scope);
            if (opened.isErr()) return ok({ outcome: "refused", refusal: opened.error });
            const { threadId, analysisId, state, derivations } = opened.value;
            const { snapshot } = state;

            const finished = finishDraft(state.document, snapshot, derivations);
            if (!finished.valid) return ok({ outcome: "gaps", gaps: finished.gaps });
            const built = await buildSessionView(
                { makeResolver: deps.makeResolver, readAccess: deps.readAccess, logger },
                { analysisId, session: ctx.session, document: finished.document, snapshot, derivations },
            );
            if (built.outcome !== "built") return ok(built);

            const value = Object.hasOwn(built.view.values, blockId) ? built.view.values[blockId] : undefined;
            if (value?.type !== "chart" && value?.type !== "figure") {
                return ok({ outcome: "no-picture", detail: `no chart block and no figure block of the draft has the id ${blockId}` });
            }
            const picture = await pagePicture(draw, value);
            if (picture.isErr()) return ok({ outcome: "no-picture", detail: picture.error });
            const { mediaType, bytes } = picture.value;
            if (bytes.length > MODEL_IMAGE_BYTE_LIMIT) {
                return ok({ outcome: "no-picture", detail: `the image takes ${bytes.length} bytes, and a look shows up to ${MODEL_IMAGE_BYTE_LIMIT}` });
            }
            if (value.type === "chart") {
                const stamped = await deps.gateway.stampSeenChart(threadId, blockId, chartHash(value));
                if (stamped.outcome !== "stamped") {
                    const detail = stamped.outcome === "failed" ? stamped.detail : "the session state row is absent";
                    logger.warn("the look did not stamp", { threadId, analysisId, blockId, detail });
                    return ok({ outcome: "no-picture", detail: `the look did not save: ${detail}` });
                }
            }
            return ok(withToolResultImages({ outcome: "looked" as const, blockId }, [{ base64: Buffer.from(bytes).toString("base64"), mediaType }]));
        },
    });
}

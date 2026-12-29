/** `look`: the agent sees a file as the person sees it, and the person gets nothing. */

import { ok, type Result } from "neverthrow";
import { z } from "zod";

import { readOpenViews } from "../../app/open-view.js";
import type { FileView } from "../../contracts/view.js";
import type { ResolveReportAsset } from "../../report-render/assets.js";
import { createDrawForModel, createDrawView } from "../../report-render/picture.js";
import type { ViewFacts } from "../../report-render/view-facts.js";
import type { WorkspaceFilesystem } from "../../workspace/filesystem.js";
import { defineTool, withToolResultImage, type Tool, type ToolError } from "../define-tool.js";
import { CalledViewSchema, calledView, lostRight } from "./called-view.js";
import { drawPicture, isPicturePath, LOOK_BOUNDS } from "./draw-picture.js";
import { drawView } from "./draw-view.js";

export type LookOutput =
    | { readonly outcome: "refused"; readonly reason: string }
    | { readonly outcome: "looked"; readonly facts?: ViewFacts; readonly pixels?: { readonly width: number; readonly height: number } };

const LookInputSchema = z.object({
    view: CalledViewSchema.describe(
        "`kind`, `path`, and only the members that you set. A member that you name takes your whole value: `filters` is the whole list, thus copy the ones that stay. " +
            "A member that you do not name stays as the person has it, when they have this file open, and else has its default. " +
            "`file` is a document, a notebook, code, or a picture that a run made. " +
            "`path` is a path of this analysis with no leading slash, a `/project/...` path, or the `/<analysisId>/...` path of another analysis. A dataset of many files is the path of its folder.",
    ),
});

/** What the tool cannot draw, because only the page of the app has the reader of it. */
const ONLY_THE_APP: Readonly<Partial<Record<FileView["kind"], string>>> = {
    cells: "a map of cells",
    image: "an image with channels",
    volume: "a scan",
    genome: "a genome",
    structure: "a structure",
};

export function createLookTool({
    workspaceFs,
    resolveAsset,
}: {
    readonly workspaceFs: WorkspaceFilesystem;
    readonly resolveAsset: ResolveReportAsset;
}): Tool<z.infer<typeof LookInputSchema>, LookOutput> {
    const draw = createDrawView(resolveAsset);
    const drawForModel = createDrawForModel(resolveAsset, LOOK_BOUNDS);
    return defineTool({
        id: "look",
        description:
            "Look at a file as the person sees it: the chart of a table, or a picture that a run made. You get the picture and its facts, and the person gets nothing. " +
            "Look when the question is about what a picture shows, or when you must see the data before you answer. " +
            "Take each number from `facts`, not from the picture. `leftOut` names what the view sets and the picture does not show. A refusal says why there is no picture.",
        inputSchema: LookInputSchema,
        view: "none",
        describeCall: ({ view }) => view.path,
        describeResult: (_input, { outcome }) => outcome,
        execute: async (input, ctx): Promise<Result<LookOutput, ToolError>> => {
            const refused = (reason: string): Result<LookOutput, ToolError> => ok({ outcome: "refused", reason });
            const { readAccess } = workspaceFs;
            const { session, signal } = ctx;
            const called = await calledView(input.view, { readAccess, session, open: await readOpenViews(readAccess, ctx) });
            if (called.isErr()) return refused(called.error);
            const { view } = called.value;
            // A refusal of a draw can hold a text of the file too, for example the names of its columns.
            const answer = async (drawn: Result<{ readonly output: LookOutput; readonly png: Uint8Array }, string>): Promise<Result<LookOutput, ToolError>> => {
                const lost = await lostRight([view], { readAccess, session });
                return lost === undefined ? drawn.match(({ output, png }) => ok(seen(output, png)), refused) : refused(lost);
            };
            if (view.kind === "table") {
                const drawn = await drawView(view, undefined, { workspaceFs, session, draw, signal });
                return answer(drawn.map(({ facts, png }) => ({ output: { outcome: "looked" as const, facts }, png })).mapErr(({ reason }) => reason));
            }
            if (view.kind === "file" && isPicturePath(view.source.path)) {
                const drawn = await drawPicture(view.source.path, { workspaceFs, session, draw: drawForModel, signal });
                return answer(drawn.map(({ pixels, png }) => ({ output: { outcome: "looked" as const, pixels }, png })));
            }
            const { path } = input.view;
            if (view.kind === "image" && isPicturePath(view.source.path))
                return refused(`give ${path} the kind \`file\`: \`image\` is for a file with channels`);
            const what = ONLY_THE_APP[view.kind] ?? "this file";
            return refused(`you did not see ${path}, thus do not say what it shows: only the app draws ${what}. The person sees it with \`show\``);
        },
    });
}

export const seen = <Output extends object>(output: Output, png: Uint8Array): Output =>
    withToolResultImage(output, { base64: Buffer.from(png).toString("base64"), mediaType: "image/png" });

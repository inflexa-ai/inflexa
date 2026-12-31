/** `look`: the agent sees a file as the person sees it, and the person gets nothing. */

import { ok, type Result } from "neverthrow";
import { z } from "zod";

import { readOpenViews } from "../../app/open-view.js";
import type { FileView } from "../../contracts/view.js";
import type { ResolveReportAsset } from "../../report-render/assets.js";
import { createDrawForModel, createDrawView } from "../../report-render/picture.js";
import type { Querier } from "../../state/db.js";
import type { WorkspaceRead } from "../../provenance/workspace-reads.js";
import type { AskDataReader } from "../../workspace/data-reader.js";
import type { WorkspaceFilesystem } from "../../workspace/filesystem.js";
import type { ReadableFile } from "../../workspace/read-access.js";
import { defineTool, withToolResultImage, type Tool, type ToolError } from "../define-tool.js";
import type { DataReaderToolOpts } from "../script/data-reader-tool.js";
import { type OnRead, recordingReads } from "../lib/call-reads.js";
import { isSlidePhoto, SLIDE_PHOTO } from "../lib/slide-photo.js";
import { hasRegions } from "../workspace/file-regions.js";
import { askAlterations } from "./ask-alterations.js";
import { askTable } from "./ask-table.js";
import { CalledViewSchema, calledView, lostRight } from "./called-view.js";
import { drawPicture, isPicturePath, LOOK_BOUNDS } from "./draw-picture.js";
import { drawReaderFile, type DrawnReaderFile } from "./draw-reader-file.js";
import { drawView } from "./draw-view.js";

export type LookOutput =
    | { readonly outcome: "refused"; readonly reason: string }
    | ({
          readonly outcome: "looked";
          readonly pixels?: { readonly width: number; readonly height: number };
          readonly leftOut?: readonly string[];
      } & DrawnReaderFile["told"]);

const LookInputSchema = z.object({
    view: CalledViewSchema.describe(
        "`kind`, `path`, and only the members that you set. A member that you name takes your whole value: `filters` is the whole list, thus copy the ones that stay. " +
            "A member that you do not name stays as the person has it, when they have this file open, and else has its default. " +
            "`file` is a document, a notebook, code, or a picture that a run made. " +
            "`path` is a path of this analysis with no leading slash, a `/project/...` path, or the `/<analysisId>/...` path of another analysis. A dataset of many files is the path of its folder.",
    ),
});

/** What the tool cannot draw, because only the page of the app has the reader of it. The data reader of a host draws the first three. */
const ONLY_THE_APP: Readonly<Partial<Record<FileView["kind"], string>>> = {
    cells: "a map of cells",
    image: "an image with channels",
    volume: "a scan",
    genome: "a genome",
    structure: "a structure",
};

export function createLookTool({
    pool,
    workspaceFs,
    resolveAsset,
    askDataReader,
    readerOpts,
}: {
    readonly pool: Querier;
    readonly workspaceFs: WorkspaceFilesystem;
    readonly resolveAsset: ResolveReportAsset;
    /** Absent: the host has no data reader, and only the app draws a map of cells, an image with channels, and a scan. */
    readonly askDataReader?: AskDataReader;
    readonly readerOpts?: DataReaderToolOpts;
}): Tool<z.infer<typeof LookInputSchema>, LookOutput> {
    const draw = createDrawView(resolveAsset);
    const drawForModel = createDrawForModel(resolveAsset, LOOK_BOUNDS);
    return defineTool({
        id: "look",
        description:
            "Look at a file as the person sees it: a chart of a table, a picture of a run, an image with channels, a slice of a scan, or a map of cells. " +
            "Only you get the picture and facts. " +
            "Look when the question is about a picture, or you must see the data. " +
            "Take numbers from the facts, not the picture. `leftOut` names what the picture lacks of the view. " +
            "Judge a stain on its channel alone, zoomed with `camera`: only its `range` makes it bright.",
        inputSchema: LookInputSchema,
        view: "none",
        describeCall: ({ view }) => view.path,
        describeResult: (_input, { outcome }) => outcome,
        execute: (input, ctx) =>
            recordingReads(async (onRead): Promise<Result<LookOutput, ToolError>> => {
                const refused = (reason: string): Result<LookOutput, ToolError> => ok({ outcome: "refused", reason });
                const { readAccess } = workspaceFs;
                const { session, signal } = ctx;
                const read: WorkspaceRead[] = [];
                const noteRead: OnRead = (one) => read.push(one);
                const called = await calledView(input.view, { readAccess, session, open: await readOpenViews(readAccess, ctx) });
                if (called.isErr()) return refused(called.error);
                const { view } = called.value;
                // A refusal of a draw can hold a text of the file too, for example the names of its columns.
                const answer = async (
                    drawn: Result<{ readonly output: Extract<LookOutput, { outcome: "looked" }>; readonly png: Uint8Array }, string>,
                    files?: readonly ReadableFile[],
                ): Promise<Result<LookOutput, ToolError>> => {
                    const lacksRegions =
                        drawn.isOk() &&
                        !("hideRegions" in view && view.hideRegions === true) &&
                        (await hasRegions({ readAccess, pool }, session, view.source.path));
                    // Nothing waits between this check and the answer.
                    const lost = await lostRight([view], { readAccess, session }, files);
                    if (lost !== undefined) return refused(lost);
                    for (const one of read) onRead(one);
                    if (drawn.isErr()) return refused(drawn.error);
                    const { output, png } = drawn.value;
                    return ok(seen(lacksRegions ? { ...output, leftOut: [...(output.leftOut ?? []), "saved regions"] } : output, png));
                };
                if (view.kind === "table") {
                    const ask = askDataReader && askAlterations({ readAccess, askDataReader, onRead: noteRead }, ctx, readerOpts);
                    const table = askDataReader && askTable({ readAccess, askDataReader, onRead: noteRead }, ctx, readerOpts);
                    const drawn = await drawView(view, undefined, { workspaceFs, session, draw, signal, ask, askTable: table, onRead: noteRead });
                    return answer(
                        drawn.map(({ facts, png }) => ({ output: { outcome: "looked" as const, facts }, png })).mapErr(({ reason }) => reason),
                        drawn.unwrapOr(undefined)?.counted,
                    );
                }
                if (view.kind === "file" && isPicturePath(view.source.path)) {
                    if (await isSlidePhoto(readAccess, session, view.source.path)) return refused(`${input.view.path}: ${SLIDE_PHOTO}`);
                    const drawn = await drawPicture(view.source.path, { workspaceFs, session, draw: drawForModel, signal, onRead: noteRead });
                    return answer(drawn.map(({ pixels, png }) => ({ output: { outcome: "looked" as const, pixels }, png })));
                }
                const { path } = input.view;
                if (view.kind === "image" && isPicturePath(view.source.path))
                    return refused(`give ${path} the kind \`file\`: \`image\` is for a file with channels`);
                if (askDataReader !== undefined && (view.kind === "cells" || view.kind === "image" || view.kind === "volume")) {
                    const { drawn, files } = await drawReaderFile(view, path, { readAccess, askDataReader, draw, opts: readerOpts, onRead: noteRead }, ctx);
                    return answer(
                        drawn
                            .map(({ png, told, leftOut }) => ({ output: { outcome: "looked" as const, ...told, leftOut }, png }))
                            .mapErr((reason) => `you did not see the file, thus do not say what it shows. ${reason}. The person can open it with \`show\``),
                        files,
                    );
                }
                const what = ONLY_THE_APP[view.kind] ?? "this file";
                return refused(`you did not see ${path}, thus do not say what it shows: only the app draws ${what}. The person sees it with \`show\``);
            }),
    });
}

export const seen = <Output extends object>(output: Output, png: Uint8Array): Output =>
    withToolResultImage(output, { base64: Buffer.from(png).toString("base64"), mediaType: "image/png" });

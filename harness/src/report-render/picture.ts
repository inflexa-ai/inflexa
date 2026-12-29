/** The picture of a chart, of a figure SVG, and of a view of the chat. The draw runs in a decode worker. */

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import type { ModelBounds } from "../lib/svg-png.js";
import { ownBuffer, withDrawingSlot, type HostTaskFailure } from "../lib/host-workers.js";
import { errorMessageOf } from "../lib/thrown.js";
import type { DrawTask, HostTaskAnswer, SvgPngTask, ViewCardTask, ViewFile } from "../workspace/decode-tasks.js";
import { resolveReportAssetFromInstallation } from "./asset-lookup.js";
import { PICTURE_FONT_ASSETS, PICTURE_WASM_ASSET, type ResolveReportAsset } from "./assets.js";
import { imageBox } from "./figure-image.js";
import { FEWER_MARKS } from "./mark-limits.js";
import type { ViewFiles } from "./view-card.js";
import { shortText } from "./view-facts.js";

/** Draws one SVG to a PNG of a width in pixels. The error is a sentence for the reader of a refusal. */
export type DrawSvg = (svg: Uint8Array, widthPx: number, signal?: AbortSignal) => Promise<Result<Uint8Array, string>>;

/**
 * Draws the card of a view from its files. `readFiles` runs after a worker is free, thus a draw that waits holds no bytes.
 * The error is a sentence for the reader of a refusal.
 */
export type DrawView = (
    view: Omit<ViewCardTask, "kind" | "files" | "wasm" | "fonts">,
    readFiles: () => Promise<Result<ViewFiles<ViewFile>, string>>,
    signal?: AbortSignal,
) => Promise<Result<HostTaskAnswer<ViewCardTask>, string>>;

/** A chart of the most rows draws in about 1 s. The host draws one picture at a time, thus each other draw waits. */
const CARD_DEADLINE_MS = 20_000;

/** The files of a view load while each other drawing waits, thus a file that does not arrive must end the draw. */
const FILES_DEADLINE_MS = 30_000;

export function createDrawSvg(resolveAsset: ResolveReportAsset = resolveReportAssetFromInstallation): DrawSvg {
    return async (svg, widthPx, signal) => {
        const library = pictureLibrary(resolveAsset);
        if (library.isErr()) return err(library.error);
        const task: SvgPngTask = { kind: "svg-png", bytes: ownBuffer(svg), widthPx, ...library.value };
        const held = await withDrawingSlot(signal, async (run) => run(task, {}));
        return held
            .andThen((drawn) => drawn)
            .mapErr((failure) => drawFailure(failure, false))
            .andThen((answer) => (answer.kind === "png" ? ok(answer.png) : err(answer.detail)));
    };
}

type Deadlines = { readonly filesMs?: number; readonly drawMs?: number };

export function createDrawView(resolveAsset: ResolveReportAsset, deadlines: Deadlines = {}): DrawView {
    return async (view, readFiles, signal) =>
        drawFromFiles(readFiles, (files, library): ViewCardTask => ({ kind: "view-card", ...view, files, ...library }), true, resolveAsset, deadlines, signal);
}

/** An SVG that a model gets: its bytes, and the width that it draws at when the bounds of the model let it. */
export type SvgForModel = { readonly svg: Uint8Array; readonly widthPx: number };

/** Draws the SVG that `readSvg` gives, in the bounds of a model. `readSvg` runs after a worker is free, thus a draw that waits holds no bytes. */
export type DrawForModel = (readSvg: () => Promise<Result<SvgForModel, string>>, signal?: AbortSignal) => Promise<Result<Uint8Array, string>>;

export function createDrawForModel(resolveAsset: ResolveReportAsset, forModel: ModelBounds, deadlines: Deadlines = {}): DrawForModel {
    return async (readSvg, signal) => {
        const taskOf = ({ svg, widthPx }: SvgForModel, library: PictureLibrary): SvgPngTask => ({
            kind: "svg-png",
            bytes: ownBuffer(svg),
            widthPx,
            forModel,
            ...library,
        });
        const drawn = await drawFromFiles(readSvg, taskOf, false, resolveAsset, deadlines, signal);
        return drawn.andThen((answer) => {
            const read = svgAnswerSchema.safeParse(answer).data;
            if (read?.kind === "unreadable") return err(read.detail);
            return read !== undefined && fits(read.png, forModel) ? ok(read.png) : err("the picture did not draw");
        });
    };
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const isPng = (bytes: Uint8Array): boolean => PNG_SIGNATURE.equals(bytes.subarray(0, PNG_SIGNATURE.length));

/** The worker parses the bytes of a file, thus its answer is data from outside. */
const svgAnswerSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("png"), png: z.instanceof(Uint8Array).refine(isPng) }),
    z.object({ kind: z.literal("unreadable"), detail: z.string().transform((text) => shortText(text, 1_000)) }),
]);

function fits(png: Uint8Array, { sidePx, bytes }: ModelBounds): boolean {
    const box = imageBox({ mediaType: "image/png", bytes: png });
    return box !== undefined && Math.max(box.widthPx, box.heightPx) <= sidePx && png.byteLength <= bytes;
}

/** Read the files and draw them, both while the drawing slot is held. */
async function drawFromFiles<Files, Task extends DrawTask>(
    readFiles: () => Promise<Result<Files, string>>,
    taskOf: (files: Files, library: PictureLibrary) => Task,
    costsLessWithFewerPoints: boolean,
    resolveAsset: ResolveReportAsset,
    { filesMs = FILES_DEADLINE_MS, drawMs = CARD_DEADLINE_MS }: Deadlines,
    signal: AbortSignal | undefined,
): Promise<Result<HostTaskAnswer<Task>, string>> {
    const library = pictureLibrary(resolveAsset);
    if (library.isErr()) return err(library.error);
    const held = await withDrawingSlot(signal, async (run, outlast) => {
        const read = readFiles();
        outlast(read);
        const files = await inTime(read, filesMs, signal);
        if (files.isErr()) return err(files.error);
        const drawn = await run(taskOf(files.value, library.value), { deadlineMs: drawMs });
        return drawn.mapErr((failure) => drawFailure(failure, costsLessWithFewerPoints));
    });
    return held.mapErr((failure) => drawFailure(failure, costsLessWithFewerPoints)).andThen((drawn) => drawn);
}

/**
 * The files that `read` gives, or the reason when they do not arrive in `filesMs` or `signal` aborts first. The port of
 * the host takes no signal, thus the read itself goes on, and it holds its decode slot until it ends.
 */
async function inTime<F>(read: Promise<Result<F, string>>, filesMs: number, signal: AbortSignal | undefined): Promise<Result<F, string>> {
    const deadline = AbortSignal.timeout(filesMs);
    const ended = signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
    const late = Promise.withResolvers<Result<F, string>>();
    const stop = (): void =>
        late.resolve(
            err(
                signal?.aborted === true
                    ? drawFailure({ kind: "aborted" }, true)
                    : "the files of the view did not arrive in time; nothing was drawn, try again",
            ),
        );
    ended.addEventListener("abort", stop, { once: true });
    try {
        // A signal that aborted before the listener gives no event.
        if (ended.aborted) stop();
        return await Promise.race([read, late.promise]);
    } finally {
        ended.removeEventListener("abort", stop);
    }
}

type PictureLibrary = Pick<SvgPngTask, "wasm" | "fonts">;

function pictureLibrary(resolveAsset: ResolveReportAsset): Result<PictureLibrary, string> {
    try {
        return ok({ wasm: resolveAsset(PICTURE_WASM_ASSET.specifier), fonts: PICTURE_FONT_ASSETS.map((asset) => resolveAsset(asset.specifier)) });
    } catch (cause) {
        // The lookup belongs to the host, and it throws for an absent file.
        return err(`the picture library did not load: ${errorMessageOf(cause) ?? "unknown cause"}`);
    }
}

function drawFailure({ kind }: HostTaskFailure, costsLessWithFewerPoints: boolean): string {
    if (costsLessWithFewerPoints && (kind === "out_of_memory" || kind === "timed_out"))
        return `the chart has more marks than a picture can hold; ${FEWER_MARKS}`;
    return `the picture did not draw (${kind.replaceAll("_", " ")})`;
}

/** The picture of a chart, of a figure SVG, and of a view of the chat. The draw runs in a decode worker. */

import { err, ok, type Result } from "neverthrow";

import { ownBuffer, runHostTask, withDecodeSlot, type HostTaskFailure } from "../lib/host-workers.js";
import { errorMessageOf } from "../lib/thrown.js";
import type { CardPngTask, HostTaskAnswer, SvgPngTask, ViewCardTask, ViewFile } from "../workspace/decode-tasks.js";
import { resolveReportAssetFromInstallation } from "./asset-lookup.js";
import { PICTURE_FONT_ASSETS, PICTURE_WASM_ASSET, type ResolveReportAsset } from "./assets.js";
import type { ChartExportSize } from "./design.js";
import type { ViewFiles } from "./view-card.js";

/** Draws one SVG to a PNG of a width in pixels. The error is a sentence for the reader of a refusal. */
export type DrawSvg = (svg: Uint8Array, widthPx: number, signal?: AbortSignal) => Promise<Result<Uint8Array, string>>;

/** Draws the option of a chart card to a PNG of the size. The error is a sentence for the reader of a refusal. */
export type DrawCard = (option: Record<string, unknown>, size: ChartExportSize, signal?: AbortSignal) => Promise<Result<Uint8Array, string>>;

/**
 * Draws the card of a view from its files. `readFiles` runs after a worker is free, thus a draw that waits holds no bytes.
 * The error is a sentence for the reader of a refusal.
 */
export type DrawView = (
    view: Omit<ViewCardTask, "kind" | "files" | "wasm" | "fonts">,
    readFiles: () => Promise<Result<ViewFiles<ViewFile>, string>>,
    signal?: AbortSignal,
) => Promise<Result<HostTaskAnswer<ViewCardTask>, string>>;

/** A chart of the most rows draws in about 1 s. A draw holds one of the few decode slots of the host. */
const CARD_DEADLINE_MS = 20_000;

export function createDrawSvg(resolveAsset: ResolveReportAsset = resolveReportAssetFromInstallation): DrawSvg {
    return async (svg, widthPx, signal) =>
        pngOf(await runDraw(resolveAsset, (library) => ({ kind: "svg-png", bytes: ownBuffer(svg), widthPx, ...library }), { signal }));
}

export function createDrawCard(resolveAsset: ResolveReportAsset = resolveReportAssetFromInstallation): DrawCard {
    return async (option, size, signal) =>
        pngOf(await runDraw(resolveAsset, (library) => ({ kind: "card-png", option, size, ...library }), { signal, deadlineMs: CARD_DEADLINE_MS }));
}

export function createDrawView(resolveAsset: ResolveReportAsset = resolveReportAssetFromInstallation, deadlineMs = CARD_DEADLINE_MS): DrawView {
    return async (view, readFiles, signal) => {
        const library = pictureLibrary(resolveAsset);
        if (library.isErr()) return err(library.error);
        const held = await withDecodeSlot(signal, async (run) => {
            const files = await readFiles();
            if (files.isErr()) return err(files.error);
            const drawn = await run({ kind: "view-card", ...view, files: files.value, ...library.value }, { deadlineMs });
            return drawn.mapErr((failure) => drawFailure(failure, true));
        });
        return held.mapErr((failure) => drawFailure(failure, true)).andThen((drawn) => drawn);
    };
}

function pngOf(drawn: Result<HostTaskAnswer<SvgPngTask>, string>): Result<Uint8Array, string> {
    return drawn.andThen((answer) => (answer.kind === "png" ? ok(answer.png) : err(answer.detail)));
}

type PictureLibrary = Pick<SvgPngTask, "wasm" | "fonts">;

/** Run one draw. A `deadlineMs` belongs to a draw that costs less with fewer points. */
async function runDraw<T extends SvgPngTask | CardPngTask>(
    resolveAsset: ResolveReportAsset,
    taskOf: (library: PictureLibrary) => T,
    { signal, deadlineMs }: { readonly signal: AbortSignal | undefined; readonly deadlineMs?: number },
): Promise<Result<HostTaskAnswer<T>, string>> {
    const library = pictureLibrary(resolveAsset);
    if (library.isErr()) return err(library.error);
    const drawn = await runHostTask(taskOf(library.value), { signal, deadlineMs });
    return drawn.mapErr((failure) => drawFailure(failure, deadlineMs !== undefined));
}

function pictureLibrary(resolveAsset: ResolveReportAsset): Result<PictureLibrary, string> {
    try {
        return ok({ wasm: resolveAsset(PICTURE_WASM_ASSET.specifier), fonts: PICTURE_FONT_ASSETS.map((asset) => resolveAsset(asset.specifier)) });
    } catch (cause) {
        // The lookup belongs to the host, and it throws for an absent file.
        return err(`the picture library did not load: ${errorMessageOf(cause) ?? "unknown cause"}`);
    }
}

function drawFailure({ kind }: HostTaskFailure, costsLessWithFewerPoints: boolean): string {
    const advice = costsLessWithFewerPoints && (kind === "out_of_memory" || kind === "timed_out") ? "; plot fewer points" : "";
    return `the picture did not draw (${kind.replaceAll("_", " ")})${advice}`;
}

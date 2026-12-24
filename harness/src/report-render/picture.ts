/** The picture of a chart, of a figure SVG, and of a figure of the chat. The draw runs in a decode worker. */

import { err, ok, type Result } from "neverthrow";

import { ownBuffer, runHostTask } from "../lib/host-workers.js";
import { errorMessageOf } from "../lib/thrown.js";
import type { CardPngTask, FigureCardTask, HostTaskAnswer, SvgPngTask } from "../workspace/decode-tasks.js";
import { resolveReportAssetFromInstallation } from "./asset-lookup.js";
import { PICTURE_FONT_ASSETS, PICTURE_WASM_ASSET, type ResolveReportAsset } from "./assets.js";
import type { ChartExportSize } from "./design.js";

/** Draws one SVG to a PNG of a width in pixels. The error is a sentence for the reader of a refusal. */
export type DrawSvg = (svg: Uint8Array, widthPx: number, signal?: AbortSignal) => Promise<Result<Uint8Array, string>>;

/** Draws the option of a chart card to a PNG of the size. The error is a sentence for the reader of a refusal. */
export type DrawCard = (option: Record<string, unknown>, size: ChartExportSize, signal?: AbortSignal) => Promise<Result<Uint8Array, string>>;

/** A figure of the chat: the JSON of its card, and the picture that the agent sees. */
export type FigurePicture = { readonly card: string; readonly png: Uint8Array };

/** Draws the card of a figure from the rows of its table. The error is a sentence for the reader of a refusal. */
export type DrawFigure = (figure: Omit<FigureCardTask, "kind" | "wasm" | "fonts">, signal?: AbortSignal) => Promise<Result<FigurePicture, string>>;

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

export function createDrawFigure(resolveAsset: ResolveReportAsset = resolveReportAssetFromInstallation): DrawFigure {
    return async (figure, signal) => {
        const drawn = await runDraw(resolveAsset, (library) => ({ kind: "figure-card", ...figure, ...library }), { signal, deadlineMs: CARD_DEADLINE_MS });
        return drawn.andThen((answer) => (answer.kind === "figure" ? ok({ card: answer.card, png: answer.png }) : err(answer.detail)));
    };
}

function pngOf(drawn: Result<HostTaskAnswer<SvgPngTask>, string>): Result<Uint8Array, string> {
    return drawn.andThen((answer) => (answer.kind === "png" ? ok(answer.png) : err(answer.detail)));
}

type PictureLibrary = Pick<SvgPngTask, "wasm" | "fonts">;

/** Run one draw. A `deadlineMs` belongs to a draw that costs less with fewer points. */
async function runDraw<T extends SvgPngTask | CardPngTask | FigureCardTask>(
    resolveAsset: ResolveReportAsset,
    taskOf: (library: PictureLibrary) => T,
    { signal, deadlineMs }: { readonly signal: AbortSignal | undefined; readonly deadlineMs?: number },
): Promise<Result<HostTaskAnswer<T>, string>> {
    let library: PictureLibrary;
    try {
        library = { wasm: resolveAsset(PICTURE_WASM_ASSET.specifier), fonts: PICTURE_FONT_ASSETS.map((asset) => resolveAsset(asset.specifier)) };
    } catch (cause) {
        // The lookup belongs to the host, and it throws for an absent file.
        return err(`the picture library did not load: ${errorMessageOf(cause) ?? "unknown cause"}`);
    }
    const drawn = await runHostTask(taskOf(library), { signal, deadlineMs });
    return drawn.mapErr(({ kind }) => {
        const advice = deadlineMs !== undefined && (kind === "out_of_memory" || kind === "timed_out") ? "; plot fewer points" : "";
        return `the picture did not draw (${kind.replaceAll("_", " ")})${advice}`;
    });
}

/** The PNG of a chart or of a figure SVG. The draw runs in a decode worker. */

import { err, ok, type Result } from "neverthrow";

import { ownBuffer, runHostTask } from "../lib/host-workers.js";
import { errorMessageOf } from "../lib/thrown.js";
import type { CardPngTask, SvgPngTask } from "../workspace/decode-tasks.js";
import { resolveReportAssetFromInstallation } from "./asset-lookup.js";
import { PICTURE_FONT_ASSETS, PICTURE_WASM_ASSET, type ResolveReportAsset } from "./assets.js";
import type { ChartExportSize } from "./design.js";

/** Draws one SVG to a PNG of a width in pixels. The error is a sentence for the reader of a refusal. */
export type DrawSvg = (svg: Uint8Array, widthPx: number, signal?: AbortSignal) => Promise<Result<Uint8Array, string>>;

/** Draws the option of a chart card to a PNG of the size. The error is a sentence for the reader of a refusal. */
export type DrawCard = (option: Record<string, unknown>, size: ChartExportSize, signal?: AbortSignal) => Promise<Result<Uint8Array, string>>;

/** A chart of the most rows draws in about 1 s. A draw holds one of the few decode slots of the host. */
const CARD_DEADLINE_MS = 20_000;

export function createDrawSvg(resolveAsset: ResolveReportAsset = resolveReportAssetFromInstallation): DrawSvg {
    return (svg, widthPx, signal) => drawPicture({ kind: "svg-png", bytes: ownBuffer(svg), widthPx }, resolveAsset, signal);
}

export function createDrawCard(resolveAsset: ResolveReportAsset = resolveReportAssetFromInstallation): DrawCard {
    return (option, size, signal) => drawPicture({ kind: "card-png", option, size }, resolveAsset, signal);
}

async function drawPicture(
    source: Omit<SvgPngTask, "wasm" | "fonts"> | Omit<CardPngTask, "wasm" | "fonts">,
    resolveAsset: ResolveReportAsset,
    signal: AbortSignal | undefined,
): Promise<Result<Uint8Array, string>> {
    let library: { readonly wasm: string; readonly fonts: string[] };
    try {
        library = { wasm: resolveAsset(PICTURE_WASM_ASSET.specifier), fonts: PICTURE_FONT_ASSETS.map((asset) => resolveAsset(asset.specifier)) };
    } catch (cause) {
        // The lookup belongs to the host, and it throws for an absent file.
        return err(`the picture library did not load: ${errorMessageOf(cause) ?? "unknown cause"}`);
    }
    const isCard = source.kind === "card-png";
    const drawn = await runHostTask({ ...source, ...library }, { signal, deadlineMs: isCard ? CARD_DEADLINE_MS : undefined });
    if (drawn.isErr()) {
        const { kind } = drawn.error;
        const advice = isCard && (kind === "out_of_memory" || kind === "timed_out") ? "; plot fewer points" : "";
        return err(`the picture did not draw (${kind.replaceAll("_", " ")})${advice}`);
    }
    return drawn.value.kind === "png" ? ok(drawn.value.png) : err(drawn.value.detail);
}

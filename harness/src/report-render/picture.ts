/** The PNG of a chart or of a figure SVG. The draw runs in a decode worker. */

import { err, ok, type Result } from "neverthrow";

import { ownBuffer, runHostTask } from "../lib/host-workers.js";
import { errorMessageOf } from "../lib/thrown.js";
import { resolveReportAssetFromInstallation } from "./asset-lookup.js";
import { PICTURE_FONT_ASSETS, PICTURE_WASM_ASSET, type ResolveReportAsset } from "./assets.js";

/** Draws one SVG to a PNG of a width in pixels. The error is a sentence for the reader of a refusal. */
export type DrawSvg = (svg: Uint8Array, widthPx: number, signal?: AbortSignal) => Promise<Result<Uint8Array, string>>;

export function createDrawSvg(resolveAsset: ResolveReportAsset = resolveReportAssetFromInstallation): DrawSvg {
    return async (svg, widthPx, signal) => {
        let library: { readonly wasm: string; readonly fonts: string[] };
        try {
            library = { wasm: resolveAsset(PICTURE_WASM_ASSET.specifier), fonts: PICTURE_FONT_ASSETS.map((asset) => resolveAsset(asset.specifier)) };
        } catch (cause) {
            // The lookup belongs to the host, and it throws for an absent file.
            return err(`the picture library did not load: ${errorMessageOf(cause) ?? "unknown cause"}`);
        }
        const task = { kind: "svg-png", bytes: ownBuffer(svg), widthPx, ...library } as const;
        const drawn = await runHostTask(task, { signal });
        if (drawn.isErr()) return err(`the picture did not draw (${drawn.error.kind.replaceAll("_", " ")})`);
        return drawn.value.kind === "png" ? ok(drawn.value.png) : err(drawn.value.detail);
    };
}

/**
 * The PNG of an SVG, through the WASM build of resvg. A figure SVG is untrusted file content, thus this module runs
 * in a decode worker (`workspace/decode-tasks.ts`), which bounds its memory and its time.
 *
 * The render loads no file and no network resource that the SVG names, and its text draws with the given fonts alone.
 */

import { readFile } from "node:fs/promises";

import { initWasm, Resvg } from "@resvg/resvg-wasm";

import { errorMessageOf } from "./thrown.js";

/** The most pixels of one picture. The width is fixed, thus the limit refuses an SVG of an extreme ratio before it draws. */
const PICTURE_PIXEL_LIMIT = 40_000_000;

/** The family that stands for each family that an SVG names and the fonts do not hold. */
const FALLBACK_FAMILY = "Arimo";

export type SvgPngInput = {
    readonly svg: Uint8Array;
    /** The width of the picture in pixels. The height keeps the ratio of the SVG. */
    readonly widthPx: number;
    /** The path of the WASM file of resvg, and the path of each font file. */
    readonly wasm: string;
    readonly fonts: readonly string[];
};

export type SvgPng = { readonly kind: "png"; readonly png: Uint8Array } | { readonly kind: "unreadable"; readonly detail: string };

let engine: Promise<Uint8Array[]> | undefined;

/** Start the WASM module and read the fonts one time for each process. The module refuses a second start. */
async function startEngine(wasm: string, fonts: readonly string[]): Promise<Uint8Array[]> {
    await initWasm(await readFile(wasm));
    return Promise.all(fonts.map((path) => readFile(path)));
}

export async function svgPng({ svg, widthPx, wasm, fonts }: SvgPngInput): Promise<SvgPng> {
    engine ??= startEngine(wasm, fonts);
    const fontBuffers = await engine;
    try {
        const picture = new Resvg(svg, {
            fitTo: { mode: "width", value: widthPx },
            background: "#ffffff",
            font: { fontBuffers, defaultFontFamily: FALLBACK_FAMILY, sansSerifFamily: FALLBACK_FAMILY, serifFamily: FALLBACK_FAMILY },
        });
        const heightPx = (widthPx * picture.height) / picture.width;
        if (!(widthPx * heightPx <= PICTURE_PIXEL_LIMIT)) {
            return {
                kind: "unreadable",
                detail: `the picture is ${String(Math.round(heightPx))} pixels high at a width of ${String(widthPx)}, which is too large`,
            };
        }
        return { kind: "png", png: picture.render().asPng() };
    } catch (cause) {
        return { kind: "unreadable", detail: errorMessageOf(cause) ?? "the SVG did not parse" };
    }
}

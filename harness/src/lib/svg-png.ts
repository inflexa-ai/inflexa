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

const WHITE = "#ffffff";

/** The family that stands for each family that an SVG names and the fonts do not hold. */
const FALLBACK_FAMILY = "Arimo";

/** The bounds of a picture that a model gets: its longer side in pixels, and its bytes. */
export type ModelBounds = { readonly sidePx: number; readonly bytes: number };

export type SvgPngInput = {
    readonly svg: Uint8Array;
    /** The width of the picture in pixels. The height keeps the ratio of the SVG. */
    readonly widthPx: number;
    /** With bounds, the picture gets smaller until it fits them, and an SVG that draws nothing is unreadable. */
    readonly forModel?: ModelBounds | undefined;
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

type PictureAt = (widthPx: number, background?: string) => InstanceType<typeof Resvg>;

/** The share of the size at each try, because the bytes of a picture show only after its draw. */
const SMALLER = [1, 0.7, 0.5, 0.35] as const;

export async function svgPng({ svg, widthPx, forModel, wasm, fonts }: SvgPngInput): Promise<SvgPng> {
    engine ??= startEngine(wasm, fonts);
    const fontBuffers = await engine;
    const pictureAt: PictureAt = (width, background) =>
        new Resvg(svg, {
            fitTo: { mode: "width", value: width },
            background,
            font: { fontBuffers, defaultFontFamily: FALLBACK_FAMILY, sansSerifFamily: FALLBACK_FAMILY, serifFamily: FALLBACK_FAMILY },
        });
    try {
        const picture = pictureAt(widthPx, WHITE);
        const heightPx = (widthPx * picture.height) / picture.width;
        if (forModel !== undefined) {
            const width = widthPx * Math.min(1, forModel.sidePx / Math.max(widthPx, heightPx));
            if (width < 1) return { kind: "unreadable", detail: "the picture is too narrow for its height" };
            return pictureForModel((share) => Math.max(1, Math.floor(width * share)), pictureAt, forModel.bytes);
        }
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

function pictureForModel(widthOf: (share: number) => number, pictureAt: PictureAt, mostBytes: number): SvgPng {
    // The engine leaves out an image that does not decode, and it reports nothing.
    if (!drawnAt(widthOf(1), pictureAt, undefined, ({ pixels }) => hasInk(pixels)))
        return { kind: "unreadable", detail: "the picture shows nothing, thus the file is damaged or empty" };
    for (const share of SMALLER) {
        const png = drawnAt(widthOf(share), pictureAt, WHITE, (image) => image.asPng());
        if (png.byteLength <= mostBytes) return { kind: "png", png };
    }
    return { kind: "unreadable", detail: "the picture holds too much detail for a look" };
}

type Image = ReturnType<ReturnType<PictureAt>["render"]>;

/** What `read` takes of one draw. The memory of a draw is in the WASM module, thus each draw gives it back before the next one. */
function drawnAt<T>(widthPx: number, pictureAt: PictureAt, background: string | undefined, read: (image: Image) => T): T {
    const picture = pictureAt(widthPx, background);
    try {
        const image = picture.render();
        try {
            return read(image);
        } finally {
            image.free();
        }
    } finally {
        picture.free();
    }
}

/** Whether one pixel of an RGBA picture is not fully transparent. */
function hasInk(pixels: Uint8Array): boolean {
    for (let alpha = 3; alpha < pixels.length; alpha += 4) if (pixels[alpha] !== 0) return true;
    return false;
}

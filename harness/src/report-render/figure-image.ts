/** The image of a figure: the types that a report shows, the data URL of the view, and the box of a raster image. */

import { extname } from "node:path/posix";

const MEDIA_TYPES: ReadonlyMap<string, string> = new Map([
    [".png", "image/png"],
    [".jpg", "image/jpeg"],
    [".jpeg", "image/jpeg"],
    [".gif", "image/gif"],
    [".webp", "image/webp"],
    [".svg", "image/svg+xml"],
]);

/** The media type of an image that each surface shows, from the extension of its path, or `undefined` for another file. */
export function figureMediaType(path: string): string | undefined {
    return MEDIA_TYPES.get(extname(path).toLowerCase());
}

export function imageDataUrl(mediaType: string, bytes: Uint8Array): string {
    return `data:${mediaType};base64,${Buffer.from(bytes).toString("base64")}`;
}

export type FigureImage = { readonly mediaType: string; readonly bytes: Uint8Array };

/** The bytes of a figure value of a view. `imageDataUrl` made the URL, thus its head ends at the first comma. */
export function figureImage(src: string): FigureImage {
    const comma = src.indexOf(",");
    return { mediaType: src.slice("data:".length, src.indexOf(";")), bytes: Buffer.from(src.slice(comma + 1), "base64") };
}

export type ImageBox = { readonly widthPx: number; readonly heightPx: number };

/** The box that the header of a PNG, a GIF, or a JPEG states, or `undefined` for bytes that hold no such header. */
export function imageBox({ mediaType, bytes }: FigureImage): ImageBox | undefined {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const box =
        mediaType === "image/png" && view.byteLength >= 24
            ? { widthPx: view.getUint32(16), heightPx: view.getUint32(20) }
            : mediaType === "image/gif" && view.byteLength >= 10
              ? { widthPx: view.getUint16(6, true), heightPx: view.getUint16(8, true) }
              : mediaType === "image/jpeg"
                ? jpegBox(view)
                : undefined;
    return box !== undefined && box.widthPx > 0 && box.heightPx > 0 ? box : undefined;
}

/** The markers `C4`, `C8`, and `CC` sit in the range of the frame headers, and they are no frame header. */
const NO_FRAME_HEADER: ReadonlySet<number> = new Set([0xc4, 0xc8, 0xcc]);

/** The box in the first frame header of a JPEG. Each segment before it states its own length. */
function jpegBox(view: DataView): ImageBox | undefined {
    let at = 2;
    while (at + 9 <= view.byteLength && view.getUint8(at) === 0xff) {
        const marker = view.getUint8(at + 1);
        if (marker >= 0xc0 && marker <= 0xcf && !NO_FRAME_HEADER.has(marker)) {
            return { widthPx: view.getUint16(at + 7), heightPx: view.getUint16(at + 5) };
        }
        at += 2 + view.getUint16(at + 2);
    }
    return undefined;
}

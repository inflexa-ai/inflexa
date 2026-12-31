/** The picture file of a run, a chat, or a drive, as the agent sees it. */

import { err, ok, type Result } from "neverthrow";

import type { AgentSession } from "../../auth/types.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { figureMediaType, imageBox, imageDataUrl } from "../../report-render/figure-image.js";
import type { DrawForModel, SvgForModel } from "../../report-render/picture.js";
import { workspaceReadOf } from "../../provenance/workspace-reads.js";
import type { WorkspaceFilesystem } from "../../workspace/filesystem.js";
import { MODEL_IMAGE_BYTE_LIMIT } from "../define-tool.js";
import type { OnRead } from "../lib/call-reads.js";

const MAX_BYTES = 16 * 1024 * 1024;
const SVG_WIDTH_PX = 1_200;

/** A model makes a larger picture smaller itself. */
export const LOOK_BOUNDS = { sidePx: 1_568, bytes: MODEL_IMAGE_BYTE_LIMIT };

export const isPicturePath = (path: string): boolean => figureMediaType(path) !== undefined;

type Pixels = { readonly width: number; readonly height: number };
export type DrawnPicture = { readonly png: Uint8Array; readonly pixels?: Pixels };

/** Draw a picture file as one PNG. The worker that draws it also decodes it, because its bytes are untrusted. The error is a sentence for the agent. */
export async function drawPicture(
    path: string,
    {
        workspaceFs,
        session,
        draw,
        signal,
        onRead,
    }: {
        readonly workspaceFs: WorkspaceFilesystem;
        readonly session: AgentSession;
        readonly draw: DrawForModel;
        readonly signal: AbortSignal | undefined;
        readonly onRead: OnRead;
    },
): Promise<Result<DrawnPicture, string>> {
    const mediaType = figureMediaType(path);
    if (mediaType === undefined || mediaType === "image/webp")
        return err("this tool sees a PNG, JPEG, GIF, or SVG picture; the person can still open the file with `show`");
    let pixels: Pixels | undefined;
    const readSvg = async (): Promise<Result<SvgForModel, string>> => {
        const file = unwrapOrThrow(await workspaceFs.readFile({ session, path, maxBytes: MAX_BYTES }));
        if (file.kind === "truncated") return err(`the picture holds ${String(file.size)} bytes, over the limit of ${String(MAX_BYTES)}`);
        if (file.kind !== "ok") return err("the picture is not there, or it changes now; try again");
        onRead(workspaceReadOf(file, true));
        if (mediaType === "image/svg+xml") return ok({ svg: file.content, widthPx: SVG_WIDTH_PX });
        const box = imageBox({ mediaType, bytes: file.content });
        if (box === undefined) return err("the picture did not parse, thus the file is damaged");
        pixels = { width: box.widthPx, height: box.heightPx };
        const size = `width="${String(box.widthPx)}" height="${String(box.heightPx)}"`;
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" ${size}><image ${size} href="${imageDataUrl(mediaType, file.content)}"/></svg>`;
        return ok({ svg: new TextEncoder().encode(svg), widthPx: box.widthPx });
    };
    return (await draw(readSvg, signal)).map((png) => ({ png, pixels }));
}

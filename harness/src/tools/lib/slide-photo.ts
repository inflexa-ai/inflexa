/** The photo of the label of a slide, which a scanner can write beside the slide. The label can hold the name of a patient. */

import type { AgentSession } from "../../auth/types.js";
import { unwrapOrThrow } from "../../lib/result.js";
import type { ReadAccess } from "../../workspace/read-access.js";

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- a word inside of a file name, and not a part of a longer word: `labels` and `label-free` are names of usual images.
const PHOTO_NAME = /(?<![a-z])(?:label|macro|barcode)(?![a-z]|-free)/i;
const SLIDE_ENDINGS = [".svs", ".ndpi", ".scn", ".mrxs", ".czi", ".ome.tif", ".ome.tiff"];
const isSlideName = (name: string): boolean => SLIDE_ENDINGS.some((ending) => name.toLowerCase().endsWith(ending));
/** The most entries of the folder that the search for a slide goes through. */
const MAX_FOLDER_ENTRIES = 5_000;

export const SLIDE_PHOTO = "this looks like the photo of a slide label, and it can hold data of a patient, thus you do not open it";

/** Whether the name of the picture at a canonical path and a slide beside it say that it is such a photo. A folder that the host does not list whole counts as one with a slide. */
export async function isSlidePhoto(readAccess: Pick<ReadAccess, "list">, session: AgentSession, canonical: string): Promise<boolean> {
    const at = canonical.lastIndexOf("/");
    if (!PHOTO_NAME.test(canonical.slice(at + 1))) return false;
    let seen = 0;
    let cursor: string | null = null;
    do {
        const listed: Awaited<ReturnType<ReadAccess["list"]>> = await readAccess.list(session, canonical.slice(0, at), { cursor });
        const page = unwrapOrThrow(listed);
        if (page.kind !== "ok") return true;
        if (page.entries.some((entry) => entry.type === "file" && isSlideName(entry.name) && entry.file.target.canonical !== canonical)) return true;
        seen += page.entries.length;
        cursor = page.nextCursor;
    } while (cursor !== null && seen < MAX_FOLDER_ENTRIES);
    return cursor !== null;
}

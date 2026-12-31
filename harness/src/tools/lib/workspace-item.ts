import { err, ok, type Result } from "neverthrow";

import type { AgentSession } from "../../auth/types.js";
import type { ImportFiles, ImportItemKind } from "../../contracts/customization-import.js";
import { presentAt } from "../../lib/present.js";
import { type WorkspaceRead, workspaceReadOf } from "../../provenance/workspace-reads.js";
import { readPartOf, type WorkspaceFilesystem } from "../../workspace/filesystem.js";
import type { ToolError } from "../define-tool.js";
import type { OnRead } from "./call-reads.js";

/** The most files that a read takes, one more than the limit of an item, thus the import pipeline refuses the item. */
const ITEM_FILE_CAP = 65;

/** Most listing calls while collecting sparse pages for one item. */
const MAX_ITEM_LIST_PAGES = 200;

/** The most bytes that the read of one file takes, one more than the limit of a file. */
const ITEM_BYTE_CAP = 512 * 1024 + 1;

function trimSlashes(path: string): string {
    let end = path.length;
    while (end > 1 && path[end - 1] === "/") end -= 1;
    return path.slice(0, end);
}

async function readDirectory(
    fs: WorkspaceFilesystem,
    session: AgentSession,
    root: string,
    onRead: OnRead | undefined,
): Promise<Result<ImportFiles, ToolError>> {
    const entries = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
        pages += 1;
        const listed = await fs.list({ session, path: root, recursive: true, cursor, limit: ITEM_FILE_CAP - entries.length });
        if (listed.isErr()) return err({ error: `The workspace did not list ${root}.`, retryable: true });
        if (listed.value.kind !== "ok") return err({ error: `The path ${root} is not a directory of this analysis.`, retryable: false });
        for (const entry of listed.value.entries) {
            if (entry.type === "file") entries.push(entry);
        }
        cursor = listed.value.nextCursor;
    } while (cursor !== null && entries.length < ITEM_FILE_CAP && pages < MAX_ITEM_LIST_PAGES);
    if (cursor !== null && entries.length < ITEM_FILE_CAP) {
        return err({ error: `The workspace did not finish listing ${root}.`, retryable: true });
    }
    const reads: WorkspaceRead[] = [];
    const read = await fs.readAccess.firstBytes(
        session,
        entries.map(({ file }) => file),
        ITEM_BYTE_CAP,
        (bytes, { target, version, size }) => {
            reads.push(workspaceReadOf({ target, version, size, part: readPartOf(bytes, 0, size) }, bytes.length === size));
            return bytes;
        },
    );
    const files: [string, Uint8Array][] = [];
    for (const [index, { name }] of entries.entries()) {
        const outcome = presentAt(read, index, "a file of the item");
        if (outcome.kind === "failed" || outcome.kind === "changed") return err({ error: `The workspace did not read ${name}.`, retryable: true });
        if (outcome.kind === "ok") files.push([name, outcome.value]);
    }
    // One file that fails refuses the folder, and then the caller gets the content of none.
    for (const one of reads) onRead?.(one);
    return ok(Object.fromEntries(files));
}

/**
 * The files of a customization item in the analysis of the session, read with the confinement of the workspace. A skill
 * or a template is a directory. An agent is one `.md` file, or a directory. The reads stop past the limits of an item,
 * thus the import pipeline refuses an item that is too large. `onRead` takes each file that it read.
 */
export async function readWorkspaceItem(
    fs: WorkspaceFilesystem,
    session: AgentSession,
    kind: ImportItemKind,
    path: string,
    onRead?: OnRead,
): Promise<Result<ImportFiles, ToolError>> {
    const root = trimSlashes(path);
    if (kind !== "agent" || !root.endsWith(".md")) return readDirectory(fs, session, root, onRead);
    const read = await fs.readFile({ session, path: root, maxBytes: ITEM_BYTE_CAP });
    if (read.isErr() || read.value.kind === "changed") return err({ error: `The workspace did not read ${root}.`, retryable: true });
    if (read.value.kind === "not_found" || read.value.kind === "out_of_scope")
        return err({ error: `The path ${root} is not a file of this analysis.`, retryable: false });
    onRead?.(workspaceReadOf(read.value, read.value.kind === "ok"));
    return ok({ [root.slice(root.lastIndexOf("/") + 1)]: read.value.content });
}

import { err, ok, type Result } from "neverthrow";

import type { AgentSession } from "../../auth/types.js";
import type { ImportFiles, ImportItemKind } from "../../contracts/customization-import.js";
import type { WorkspaceFilesystem } from "../../workspace/filesystem.js";
import type { ToolError } from "../define-tool.js";

/** The most files that a read takes, one more than the limit of an item, thus the import pipeline refuses the item. */
const ITEM_FILE_CAP = 65;

/** The most bytes that the read of one file takes, one more than the limit of a file. */
const ITEM_BYTE_CAP = 512 * 1024 + 1;

function trimSlashes(path: string): string {
    let end = path.length;
    while (end > 1 && path[end - 1] === "/") end -= 1;
    return path.slice(0, end);
}

async function readDirectory(fs: WorkspaceFilesystem, session: AgentSession, root: string): Promise<Result<ImportFiles, ToolError>> {
    const files: Record<string, Uint8Array> = {};
    const pending = [""];
    while (pending.length > 0) {
        const relative = pending.shift() ?? "";
        const listed = await fs.list({ session, path: relative === "" ? root : `${root}/${relative}` });
        if (listed.isErr()) return err({ error: `The workspace did not list ${root}.`, retryable: true });
        if (listed.value.kind !== "ok") return err({ error: `The path ${root} is not a directory of this analysis.`, retryable: false });
        for (const entry of listed.value.entries) {
            const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
            if (entry.type === "directory") {
                pending.push(path);
                continue;
            }
            if (Object.keys(files).length >= ITEM_FILE_CAP) return ok(files);
            const read = await fs.readFile({ session, path: `${root}/${path}`, maxBytes: ITEM_BYTE_CAP });
            if (read.isErr()) return err({ error: `The workspace did not read ${path}.`, retryable: true });
            if (read.value.kind === "ok" || read.value.kind === "truncated") files[path] = read.value.content;
        }
    }
    return ok(files);
}

/**
 * The files of a customization item in the analysis of the session, read with the confinement of the workspace. A skill
 * or a template is a directory. An agent is one `.md` file, or a directory. The reads stop past the limits of an item,
 * thus the import pipeline refuses an item that is too large.
 */
export async function readWorkspaceItem(
    fs: WorkspaceFilesystem,
    session: AgentSession,
    kind: ImportItemKind,
    path: string,
): Promise<Result<ImportFiles, ToolError>> {
    const root = trimSlashes(path);
    if (kind !== "agent" || !root.endsWith(".md")) return readDirectory(fs, session, root);
    const read = await fs.readFile({ session, path: root, maxBytes: ITEM_BYTE_CAP });
    if (read.isErr() || read.value.kind === "not_found" || read.value.kind === "out_of_scope")
        return err({ error: `The path ${root} is not a file of this analysis.`, retryable: false });
    return ok({ [root.slice(root.lastIndexOf("/") + 1)]: read.value.content });
}

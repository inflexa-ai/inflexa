/**
 * `list_files` tool — directory listing over the workspace read seam.
 *
 * Dependency-bearing factory (see the harness-durable-runtime spec): captures the `WorkspaceFilesystem`, the pool of the download ledger,
 * and the optional working directory relative paths resolve against (see the harness-workspace-tools spec).
 * Expected outcomes are data variants — a missing path is `not_found`, a path
 * escaping the analysis tree is `out_of_scope`.
 */

import { ok, type Result } from "neverthrow";
import { z } from "zod";

import { defineTool, type Tool, type ToolError } from "../define-tool.js";
import { unwrapOrThrow } from "../../lib/result.js";
import type { Querier } from "../../state/db.js";
import { downloadFactsOf, projectFileOf } from "./download-sources.js";
import type { WorkspaceFilesystem } from "../../workspace/filesystem.js";
import { MAX_LIST_PAGE } from "../../workspace/host-files.js";
import { withAnalysisId, type FromAnalysis } from "../../workspace/read-access.js";

type ListedEntry =
    | { readonly name: string; readonly type: "directory" }
    | { readonly name: string; readonly type: "file"; readonly size: number; readonly source?: string; readonly reason?: string };

type ListFilesOutput =
    | {
          status: "ok";
          path: string;
          entries: readonly ListedEntry[];
          fromAnalysis?: FromAnalysis;
          /** Present when the directory holds more entries. */
          more?: { readonly cursor: string; readonly next: string };
      }
    | { status: "not_found"; path: string }
    | { status: "out_of_scope"; path: string };

const ListFilesInputSchema = z.object({
    path: z
        .string()
        .min(1)
        .describe(
            "Directory path. Relative paths resolve against your working directory; an absolute '/<analysisId>/...' path against the root of that analysis; " +
                "'/project' lists the sources of the project files.",
        ),
    cursor: z.string().min(1).optional().describe("The `more.cursor` of the listing before of the same path, for its next entries. Absent: the first entries."),
});

export function createListFilesTool(fs: WorkspaceFilesystem, pool: Querier, workingDir?: string): Tool<z.infer<typeof ListFilesInputSchema>, ListFilesOutput> {
    return defineTool({
        id: "list_files",
        concurrent: true,
        description:
            "List the entries (files and directories, with file sizes) in a directory of the analysis's own workspace tree, " +
            "of the project files at '/project', or of another analysis that the project map names. It reads the directory directly and runs no sandbox " +
            `command. It gives at most ${MAX_LIST_PAGE} entries, and \`more\` tells how to get the next ones. ` +
            "It does not recurse: a listing of '/project' gives the folder of each source and no file, and the data profile names the files below. Its scope is those roots and nothing else: it never reaches another directory, including the host process's " +
            "current working directory. Missing and out-of-scope paths return a data variant, not an error. A listing of another analysis carries " +
            "`fromAnalysis`, and a file that a download gave carries its `source` and the `reason` that the call gave for it. A relative path resolves against your working directory; a file that you did not make in this step has an absolute '/<analysisId>/...' path.",
        inputSchema: ListFilesInputSchema,
        view: {
            input: (input) => input,
            result: (_input, result) => (result.status === "ok" ? withAnalysisId(result) : result),
            error: true,
        },
        // The directory IS the call — two listings differ by nothing else.
        describeCall: ({ path, cursor }) => (cursor === undefined ? path : `${path} (next entries)`),
        execute: async ({ path, cursor }, ctx): Promise<Result<ListFilesOutput, ToolError>> => {
            const result = unwrapOrThrow(await fs.list({ session: ctx.session, path, workingDir, cursor }));
            switch (result.kind) {
                case "ok": {
                    const downloads = await downloadFactsOf(
                        pool,
                        result.entries.map((entry) => (entry.type === "file" ? projectFileOf(entry.file.target, entry.file.version) : undefined)),
                    );
                    const entries = result.entries.map((entry, index): ListedEntry => {
                        if (entry.type !== "file") return entry;
                        const download = downloads[index];
                        return { name: entry.name, type: "file", size: entry.file.size, source: download?.source, reason: download?.reason };
                    });
                    const more =
                        result.nextCursor === null
                            ? undefined
                            : { cursor: result.nextCursor, next: "The directory holds more entries. Call list_files again with this path and this cursor." };
                    return ok({ status: "ok" as const, path, entries, more, fromAnalysis: result.target?.fromAnalysis });
                }
                case "not_found":
                    return ok({ status: "not_found" as const, path });
                case "out_of_scope":
                    return ok({ status: "out_of_scope" as const, path });
            }
        },
    });
}

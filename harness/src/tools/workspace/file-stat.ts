/**
 * `file_stat` tool — type + size of a workspace path over the read seam.
 *
 * Dependency-bearing factory (see the harness-durable-runtime spec): captures the `WorkspaceFilesystem`, the pool of the download ledger,
 * and the optional working directory relative paths resolve against (see the harness-workspace-tools spec).
 * Expected outcomes are data variants — `not_found` / `out_of_scope`.
 */

import { ok, type Result } from "neverthrow";
import { z } from "zod";

import { defineTool, type Tool, type ToolError } from "../define-tool.js";
import { describeSource } from "../../downloads/source.js";
import { unwrapOrThrow } from "../../lib/result.js";
import type { Querier } from "../../state/db.js";
import { downloadsOf, projectFileOf } from "./download-sources.js";
import type { WorkspaceFilesystem } from "../../workspace/filesystem.js";
import { withAnalysisId, type FromAnalysis } from "../../workspace/read-access.js";

type FileStatOutput =
    | { status: "ok"; path: string; type: "file" | "directory"; size: number; source?: string; reason?: string; fromAnalysis?: FromAnalysis }
    | { status: "not_found"; path: string }
    | { status: "out_of_scope"; path: string };

const FileStatInputSchema = z.object({
    path: z
        .string()
        .min(1)
        .describe("Path to stat. Relative paths resolve against your working directory; " + "an absolute '/<analysisId>/...' path against the analysis root."),
});

export function createFileStatTool(fs: WorkspaceFilesystem, pool: Querier, workingDir?: string): Tool<z.infer<typeof FileStatInputSchema>, FileStatOutput> {
    return defineTool({
        id: "file_stat",
        concurrent: true,
        description:
            "Stat a workspace path: whether it is a file or directory and its size " +
            "in bytes. It reads the workspace directly and runs no sandbox command. Use before reading to size a file. Missing and out-of-scope " +
            "paths return a data variant, not an error. A file that a download gave carries its `source`, and the `reason` that the call gave for it." +
            " A relative path resolves against your working directory; a file that you did not make in this step has an absolute '/<analysisId>/...' path.",
        inputSchema: FileStatInputSchema,
        view: {
            input: (input) => input,
            result: (_input, result) => (result.status === "ok" ? withAnalysisId(result) : result),
            error: true,
        },
        describeCall: "none",
        execute: async ({ path }, ctx): Promise<Result<FileStatOutput, ToolError>> => {
            const result = unwrapOrThrow(await fs.stat({ session: ctx.session, path, workingDir }));
            switch (result.kind) {
                case "ok": {
                    const [download] = await downloadsOf(pool, [result.type === "file" ? projectFileOf(result.target, result.version) : undefined]);
                    return ok({
                        status: "ok" as const,
                        path,
                        type: result.type,
                        size: result.size,
                        source: download && describeSource(download.source),
                        reason: download?.reason ?? undefined,
                        fromAnalysis: result.target?.fromAnalysis,
                    });
                }
                case "not_found":
                    return ok({ status: "not_found" as const, path });
                case "out_of_scope":
                    return ok({ status: "out_of_scope" as const, path });
            }
        },
    });
}

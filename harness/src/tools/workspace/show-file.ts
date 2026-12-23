/**
 * `show_file`: shows files that the session can read, as one `data-file-reference` card.
 *
 * The card holds paths only, and a host resolves each file when a person opens it. An entry holds the path below the
 * root of its analysis, with the marker `fromAnalysis` for another analysis, or the canonical path of a project file.
 * The id of the card comes from its files, thus an identical call gives the same id.
 */

import { ok, type Result } from "neverthrow";
import { presentFirst } from "../../lib/present.js";
import { z } from "zod";

import { unwrapOrThrow } from "../../lib/result.js";
import type { FileReferenceEntry } from "../../contracts/chat-parts.js";
import { deriveRunId, fileGroupHash, fileReferenceCard, MAX_FILES } from "../../memory/card-builders.js";
import type { WorkspaceFilesystem } from "../../workspace/filesystem.js";
import { defineTool, type Tool, type ToolError } from "../define-tool.js";
import { validatePath } from "../lib/path-validation.js";

type ShowFileOutput = { shown: false; reason: "invalid_path" } | { shown: true; id: string };

const ShowFileInputSchema = z.object({
    title: z.string().optional().describe("Group heading shown above the card or gallery"),
    files: z
        .array(
            z.object({
                path: z
                    .string()
                    .describe(
                        "A path of this analysis with no leading slash and no `..` (e.g., 'runs/run-abc/step-1/figures/volcano.png'), the '/project/...' path of a project file, or the '/<analysisId>/...' path of a file of another analysis",
                    ),
                caption: z.string().optional().describe("One-sentence context rendered beside this file"),
            }),
        )
        .min(1)
        .max(MAX_FILES)
        .describe(
            `The files to show together, 1 to ${MAX_FILES} per call; multiple render as ONE gallery card. Pass all the figures that one prose section discusses in a single call. Figures for different sections go in separate calls.`,
        ),
});

/** `readAccess` decides each absolute path, with the view of the session. */
export function createShowFileTool({ readAccess }: Pick<WorkspaceFilesystem, "readAccess">): Tool<z.infer<typeof ShowFileInputSchema>, ShowFileOutput> {
    return defineTool({
        id: "show_file",
        description:
            "Display existing files in chat by path — images, CSVs, PDFs, notebooks, logs, and a `.pdb` or `.cif` structure that a step wrote. " +
            "It takes each file that you can read: an output of this or another analysis, and a file of the project, for example a sample sheet or a download. " +
            "The card references the file directly and its content is fetched when the user views it: you never read, " +
            "inline, or paste the bytes. Pick this tool by what you are referencing, not by how the output looks: " +
            "Not for content you composed (a table, a snippet: use `show_user`, a chart: use `draw_chart`), and not for a stored plan (`show_plan`). " +
            "A path of this analysis is analysis-rooted (no leading slash, no `..`). A project file keeps its '/project/...' path, and a file of another analysis its '/<analysisId>/...' path; the card marks the output of another analysis. " +
            "Show a dataset of many files (a Zarr store, a 10x folder, a DICOM series) by the path of its folder, as one card. " +
            "Discover paths with `workspace_search` or `list_files`. " +
            "The tool checks each path, not that the file exists, so a wrong path fails only when the user views the card; " +
            "`shown: false` with `invalid_path` means a path has a `..` segment, names a place that you cannot read, or names a whole drive or analysis. " +
            "Up to 10 files per call, rendered as one gallery: pass all the figures that one prose section discusses in one call. " +
            "Markdown image syntax that points at a workspace file does not render, so this tool is the only way to show one.",
        inputSchema: ShowFileInputSchema,
        view: "none",
        // `.min(1)` on `files` makes index 0 total after the parse.
        describeCall: ({ files }) => (files.length === 1 ? presentFirst(files, "the shown file").path : `${files.length} files`),
        execute: async (input, ctx): Promise<Result<ShowFileOutput, ToolError>> => {
            const absolute = input.files.filter((file) => file.path.startsWith("/"));
            const decisions =
                absolute.length === 0
                    ? []
                    : unwrapOrThrow(
                          await readAccess.allows(
                              ctx.session,
                              absolute.map((file) => file.path),
                          ),
                      );
            const decided = new Map(absolute.map((file, index) => [file.path, decisions[index]]));
            const entries: Omit<FileReferenceEntry, "runId">[] = [];
            for (const file of input.files) {
                const decision = decided.get(file.path);
                if (decision === undefined) {
                    // A malformed/traversal path yields no card — an expected outcome the model can self-correct.
                    if (validatePath(file.path) !== null) return ok({ shown: false as const, reason: "invalid_path" as const });
                    entries.push({ path: file.path, caption: file.caption });
                    continue;
                }
                if (decision.kind !== "ok" || validatePath(decision.relative) !== null) return ok({ shown: false as const, reason: "invalid_path" as const });
                const path = decision.root.kind === "index_root" ? decision.canonical : decision.relative;
                entries.push({ path, caption: file.caption, fromAnalysis: decision.fromAnalysis });
            }
            const card = fileReferenceCard(input.title, entries);
            await ctx.emit({ type: "data-file-reference", source: ctx.session.provenance, data: card });
            return ok({ shown: true as const, id: card.id });
        },
    });
}

/** Exposed for tests. */
export const __testing = { validatePath, deriveRunId, groupHash: fileGroupHash, MAX_FILES };

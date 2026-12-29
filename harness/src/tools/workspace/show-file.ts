/**
 * `show_file`: shows files that the session can read, as one `data-file-reference` card.
 *
 * The card holds paths only, and a host resolves each file when a person opens it. An entry holds the path below the
 * root of its analysis, with the marker `fromAnalysis` for another analysis, or the canonical path of a project file.
 * With a view, the card also opens its one file as that view: in a tab of an app that has views, and else from the card.
 * The id of the card comes from its files, thus an identical call gives the same id. With a view, it also comes from the call.
 */

import { err, ok, type Result } from "neverthrow";
import { presentFirst } from "../../lib/present.js";
import { z } from "zod";

import { unwrapOrThrow } from "../../lib/result.js";
import { NOT_IN_THE_OPEN_TAB, personGotFrom, readOpenView, shownTab, type PersonGot } from "../../app/open-view.js";
import type { FileReferenceEntry } from "../../contracts/chat-parts.js";
import { ViewSchema, type LiveView, type View } from "../../contracts/view.js";
import { deriveRunId, fileGroupHash, fileReferenceCard, liveViewOf, MAX_FILES } from "../../memory/card-builders.js";
import type { WorkspaceFilesystem } from "../../workspace/filesystem.js";
import { defineTool, type Tool, type ToolError } from "../define-tool.js";
import { validatePath } from "../lib/path-validation.js";
import { shortViewInput, viewOfShort } from "./short-view.js";

type ShowFileOutput =
    | { shown: false; reason: "invalid_path" }
    | { shown: false; reason: "invalid_view" | "not_in_the_open_tab"; detail: string }
    | { shown: true; id: string; personGot: PersonGot };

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
            `The files to show together, 1 to ${MAX_FILES} per call; multiple render as ONE gallery card. Pass the one file that answers, or the files that the person asked for.`,
        ),
    view: shortViewInput
        .optional()
        .describe(
            'For one file: how it shows, and only the controls that you set. With `tab: "open"`, each control that you do not name stays as the person set it.',
        ),
    tab: z
        .enum(["new", "open"])
        .optional()
        .describe(
            "With `view`. `new` is for the one view that is your answer. `open` changes the view that the person has open, only when they ask for that. Absent: the card links to the view.",
        ),
});

/** `readAccess` decides each path, with the view of the session. */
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
            "With `view`, one file shows as you describe it, for example a map of cells colored by a gene. For a chart of a table, use `draw_chart` and `show_user`. " +
            "`personGot` says what the person got. " +
            "Show the one file that answers, or the files that the person asked for, up to 10 in one gallery. " +
            "Markdown image syntax that points at a workspace file does not render, so this tool is the only way to show one.",
        inputSchema: ShowFileInputSchema,
        view: "none",
        // `.min(1)` on `files` makes index 0 total after the parse.
        describeCall: ({ files }) => (files.length === 1 ? presentFirst(files, "the shown file").path : `${files.length} files`),
        execute: async (input, ctx): Promise<Result<ShowFileOutput, ToolError>> => {
            const isMalformed = ({ path }: { readonly path: string }): boolean => !path.startsWith("/") && validatePath(path) !== null;
            // A malformed path yields no card — an expected outcome the model can self-correct.
            if (input.files.some(isMalformed)) return ok({ shown: false as const, reason: "invalid_path" as const });
            const decisions = unwrapOrThrow(
                await readAccess.allows(
                    ctx.session,
                    input.files.map((file) => file.path),
                ),
            );
            const entries: Omit<FileReferenceEntry, "runId">[] = [];
            const canonical: string[] = [];
            for (const [index, { caption }] of input.files.entries()) {
                const decision = decisions[index];
                if (decision?.kind !== "ok" || validatePath(decision.relative) !== null) return ok({ shown: false as const, reason: "invalid_path" as const });
                const path = decision.root.kind === "index_root" ? decision.canonical : decision.relative;
                entries.push({ path, caption, fromAnalysis: decision.fromAnalysis });
                canonical.push(decision.canonical);
            }
            const tab = shownTab(input.tab, ctx.messages);
            const live = await liveViewIn(input, tab, canonical, () => readOpenView(readAccess, ctx));
            if (live.isErr()) return ok({ shown: false as const, ...live.error });
            const card = fileReferenceCard(input.title, entries, live.value && { liveView: live.value, callId: ctx.invocationId });
            await ctx.emit({ type: "data-file-reference", source: ctx.session.provenance, data: card });
            return ok({ shown: true as const, id: card.id, personGot: personGotFrom(tab) });
        },
    });
}

type NoView = { reason: "not_in_the_open_tab" | "invalid_view"; detail: string };

async function liveViewIn(
    { view: short, tab: asked }: z.infer<typeof ShowFileInputSchema>,
    tab: "new" | "open" | null,
    [path, ...others]: readonly string[],
    openView: () => Promise<View | undefined>,
): Promise<Result<LiveView | undefined, NoView>> {
    const invalid = (detail: string): NoView => ({ reason: "invalid_view", detail });
    if (short === undefined) return asked === undefined ? ok(undefined) : err(invalid("give `view` with `tab`"));
    if (path === undefined || others.length > 0) return err(invalid("a `view` is for one file"));
    const open = tab === "open" ? await openView() : ViewSchema.parse({ kind: short.kind, source: { path } });
    if (open?.kind !== short.kind || !("source" in open) || open.source.path !== path) return err(NOT_IN_THE_OPEN_TAB);
    return viewOfShort(short, open)
        .map((view) => liveViewOf(view, tab === null ? undefined : {}))
        .mapErr(invalid);
}

/** Exposed for tests. */
export const __testing = { validatePath, deriveRunId, groupHash: fileGroupHash, MAX_FILES };

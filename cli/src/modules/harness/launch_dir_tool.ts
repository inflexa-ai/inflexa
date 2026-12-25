/**
 * list_launch_dir — a read-only conversation-agent tool that enumerates candidate
 * files in the analysis's anchor/launch folder (the folder the user launched
 * `inflexa` in), so the agent can surface files that exist on disk but are not yet
 * sources of the project.
 *
 * The harness's own workspace file tools are scoped to the analysis TREE
 * (`{anchor}/.inflexa/analyses/<slug>/`); the launch folder is its parent and
 * resolves out of scope there. Listing it is a host concept — the harness has no
 * notion of a launch directory — so the CLI injects this tool through the
 * `hostTools` seam. The walk ({@link walkFiles}) leaves out `.git`/`.inflexa`/tooling
 * noise and follows no link, the quarantined junk is filtered here, and it writes nothing.
 */

import { realpath } from "node:fs/promises";
import { join } from "node:path";

import { defineTool, scopeResource, type Tool, type ToolError } from "@inflexa-ai/harness";
import { ok, type Result } from "neverthrow";
import { z } from "zod";

import { sourcePlacesOf, type SourcePlace } from "../project/project.ts";
import { MARKER_READ_LIMIT_MS, probeMarker } from "../anchor/anchor.ts";
import { withinDeadline } from "../../lib/timer.ts";
import { getAnchor } from "../../db/primary_query.ts";
import { findAnalysis } from "../analysis/analysis.ts";
import { quarantineReason } from "@inflexa-ai/harness/input-scan/quarantine.js";
import { DEFAULT_WALK_OPTS, walkFiles, type WalkOpts } from "../staging/staging.ts";
import { markerPath } from "../../lib/paths.ts";

/** One candidate file under the launch folder: its anchor-relative path, size, and whether it is already a source of the project, or inside one. */
type LaunchDirEntry = { readonly path: string; readonly size: number; readonly source: boolean };

/**
 * The tool outcome as data on the ok channel. `no_analysis` means there is no analysis
 * to act on — reached outside an analysis scope, or the scoped analysis row is gone;
 * `no_anchor` means the analysis exists but its home folder could not be located on disk
 * (a moved/deleted anchor, or a marker that a link gives — a routine desync, not a fault);
 * `error` is a genuine fault (a DB failure, or an unreadable launch folder); `listed` carries
 * the candidates, sorted by path, and `truncated` when the walk stopped at its limit.
 */
type LaunchDirResult =
    | { readonly status: "no_analysis" }
    | { readonly status: "no_anchor" }
    | { readonly status: "error"; readonly message: string }
    | { readonly status: "listed"; readonly folder: string; readonly entries: readonly LaunchDirEntry[]; readonly truncated: boolean };

/** The real path of `path`, when its `.inflexa` is a plain folder and its marker a plain file, else `null`. */
async function linkFreeRoot(path: string, lstatOf: WalkOpts["lstat"]): Promise<string | null> {
    const real = await realpath(path).catch(() => null);
    if (real === null) return null;
    const [dot, id] = await Promise.all([lstatOf(join(real, ".inflexa")), lstatOf(markerPath(real))].map((facts) => facts.catch(() => null)));
    return dot?.isDirectory() === true && id?.isFile() === true ? real : null;
}

/**
 * The real path of the folder of the anchor, when its cached path holds the marker of the anchor, else `null`. It
 * writes no anchor row: a listing is no sighting of the person, and the resolve of a moved folder belongs to an act of
 * the person. A link at `.inflexa` or at its `id` gives the folder the marker of another folder, thus such a marker
 * proves nothing. Each disk read has the deadline of a marker read of a resolve, thus a hung mount stops no request.
 */
async function verifiedFolderOf(anchorId: string, lstatOf: WalkOpts["lstat"]): Promise<string | null> {
    const anchor = getAnchor(anchorId).unwrapOr(null);
    if (anchor === null) return null;
    const root = await withinDeadline(linkFreeRoot(anchor.cachedPath, lstatOf), MARKER_READ_LIMIT_MS, { unref: true });
    if (root.kind === "timeout" || root.value === null) return null;
    return (await probeMarker(root.value, anchorId)) === "match" ? root.value : null;
}

/** Build the `list_launch_dir` conversation tool. Read-only; needs no host deps. */
export function createLaunchDirTool(walk: WalkOpts = DEFAULT_WALK_OPTS): Tool<Record<string, never>, LaunchDirResult> {
    return defineTool({
        id: "list_launch_dir",
        description:
            "List the files in the folder the user launched `inflexa` from — the process's current working directory " +
            "(the launch, or anchor, folder), which lies OUTSIDE this analysis's workspace tree. " +
            "Reach for this whenever the user asks about 'the cwd', 'the current directory', 'this folder/directory', or " +
            "'where I ran/started/launched inflexa' — those phrasings mean THIS folder, not the analysis tree. The " +
            "file tools read a file of this folder only when it is already in a source, at its path under `/project/`. " +
            "Each file comes back with its path relative to the folder, its size, and whether it is ALREADY a source of the " +
            "project, or inside one — so this is also how you discover candidate files the user may want added as sources " +
            "(offer to add only the ones that are not). Read-only: it attaches nothing — use the source tool to attach a path " +
            "after the user agrees.",
        inputSchema: z.object({}),
        view: "none",
        // The schema is empty, thus every call is identical and no detail can tell
        // one from another. `execute` resolves the folder from the anchor of the
        // analysis, and the caller supplies nothing. A constant line would restate
        // the name of the tool beside the name of the tool, and it would imply a
        // variation that does not exist.
        describeCall: "none",
        execute: async (_input, ctx): Promise<Result<LaunchDirResult, ToolError>> => {
            const analysisId = scopeResource(ctx.session.scope).resourceId;

            // Keep the miss conditions distinct: a real DB fault is an `error`, a vanished analysis row
            // is `no_analysis`, and only an anchor folder that cannot be located on disk is `no_anchor`.
            const found = findAnalysis(analysisId);
            if (found.isErr()) return ok({ status: "error" as const, message: `could not load the analysis: ${found.error.type}` });
            if (!found.value) return ok({ status: "no_analysis" as const });

            const folder = await verifiedFolderOf(found.value.anchorId, walk.lstat);
            if (folder === null) return ok({ status: "no_anchor" as const });

            const walked = await walkFiles(folder, walk);
            if (walked.skipped.includes("")) return ok({ status: "error" as const, message: "could not read the launch folder" });

            const listed = walked.files.filter((file) => quarantineReason(file.rel) === undefined);
            const marked = sourcePlacesOf(
                found.value.projectId,
                listed.map((file) => ({ path: join(folder, file.rel), isFile: true })),
                // A read failure only costs the item marks, never the listing.
            ).unwrapOr(new Map<string, SourcePlace>());
            const entries: LaunchDirEntry[] = listed.map((file) => ({ path: file.rel, size: file.size, source: marked.has(join(folder, file.rel)) }));
            entries.sort((a, b) => a.path.localeCompare(b.path));

            return ok({ status: "listed" as const, folder, entries, truncated: walked.truncated });
        },
    });
}

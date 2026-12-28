/**
 * manage_sources — an IN-PROCESS conversation-agent tool that lists the items of the Local files of the project of the
 * analysis, and adds a path that the person approves (project-sources, "The agent adds an item only after the approval
 * of the person"). It removes nothing: a remove changes what each analysis of the project reads, thus only a person
 * removes an item, through `inflexa source rm`, the TUI, or Flamme.
 *
 * Each add asks the person, also for a path in the folder of the analysis, and the request shows the real path and the
 * copy warning. The source rules run before the request, thus the person never approves a path that the rules refuse.
 * They run again in the add, and the add takes only the real paths that the request of its call showed.
 */

import { realpath } from "node:fs/promises";

import { randomUUIDv7 } from "bun";
import { defineTool, scopeResource, DETAIL_MAX_LENGTH, type AgentSession, type AskRequest, type Tool, type ToolError } from "@inflexa-ai/harness";
import { ok, type Result } from "neverthrow";
import { z } from "zod";

import { addItems } from "../../db/primary_mutation.ts";
import { getProjectSource, listItems, listUncopiedItemPaths } from "../../db/primary_query.ts";
import { resolveAnchor, resolvedPathOrCached } from "../anchor/anchor.ts";
import { findAnalysis } from "../analysis/analysis.ts";
import { copyWarningOf, DEFAULT_COPY_PROBE_OPTS, type CopyProbeOpts } from "../staging/link.ts";
import { describeSourceRule, linkNoticeOf } from "../../api/sources.ts";
import { passCountsSchema } from "../staging/pass.ts";
import { displayPath } from "../../lib/project_name.ts";
import { checkSourcePaths, type RefusedSource } from "../staging/rules.ts";
import type { Analysis } from "../../types/analysis.ts";
import type { ItemRef } from "../../types/source.ts";

/** The most paths of one add: the bound of the add routes, because each path costs a `realpath` and a `stat` of each folder above it. */
const MAX_ADD_PATHS = 1000;

/** The most items that a list gives the agent. `total` still counts each one. */
const LIST_CAP = 200;

/** An item of the Local files of the project as reported to the agent: its real path, its entry under `/project/{sourceId}/`, and its kind. */
type ItemEntry = { readonly path: string; readonly entry: string; readonly isDir: boolean };

/**
 * The tool outcome as data on the ok channel. `no_analysis` means there is no analysis to act
 * on — reached outside an analysis scope, or the scoped analysis row is gone; `no_anchor` means
 * the analysis exists but its home folder could not be located on disk (a moved/deleted anchor —
 * a routine desync, not a fault); `error` is a genuine fault (a DB failure).
 */
type ManageSourcesResult =
    | { readonly status: "no_analysis" }
    | { readonly status: "no_anchor" }
    | { readonly status: "refused"; readonly path: string; readonly reason: string }
    /** The real paths of the add are not the paths that the person approved for this call: ask again. */
    | { readonly status: "not_approved" }
    | { readonly status: "added"; readonly sourceId: string; readonly items: readonly ItemEntry[] }
    | { readonly status: "listed"; readonly items: readonly ItemEntry[]; readonly total: number; readonly notice?: string }
    | { readonly status: "error"; readonly message: string };

/** What the `manage_sources` tool reads and starts beyond SQLite. Tests replace each one. */
export type ManageSourcesToolOpts = {
    readonly copyProbe: CopyProbeOpts;
    /** Queue the pass of the source of an add. A runtime that no server holds has no queue, and the next chat open passes it. */
    readonly queuePass: (sourceId: string) => void;
};

/** The production {@link ManageSourcesToolOpts}, with no queue of the passes. */
export const DEFAULT_MANAGE_SOURCES_TOOL_OPTS: ManageSourcesToolOpts = { copyProbe: DEFAULT_COPY_PROBE_OPTS, queuePass: () => undefined };

/** How many approved adds the tool keeps for their `execute`. A request that the person denied leaves its entry. */
const APPROVED_ADDS_MAX = 256;

/** The analysis of the session and the real path of its folder, or the outcome that ends the call. */
async function analysisFolder(session: AgentSession): Promise<{ analysis: Analysis; folder: string } | ManageSourcesResult> {
    // Keep the three ways this can miss distinct: a real DB fault is an `error` (not a silently-degraded
    // `no_anchor`); a vanished analysis row is `no_analysis`; only a folder that cannot be located is `no_anchor`.
    const found = findAnalysis(scopeResource(session.scope).resourceId);
    if (found.isErr()) return { status: "error", message: `could not load the analysis: ${found.error.type}` };
    if (!found.value) return { status: "no_analysis" };
    const anchor = await resolveAnchor(found.value.anchorId).map(resolvedPathOrCached).unwrapOr(null);
    const folder =
        anchor === null
            ? null
            : await realpath(anchor).then(
                  (real) => real,
                  () => null,
              );
    if (folder === null) return { status: "no_anchor" };
    return { analysis: found.value, folder };
}

/** The checked items of an add, with a relative path joined to the real path of the folder of the analysis, or the outcome that ends the call. */
async function checkedAdd(paths: readonly string[], session: AgentSession): Promise<{ analysis: Analysis; refs: ItemRef[] } | ManageSourcesResult> {
    if (paths.length === 0) return { status: "error", message: "add requires at least one path" };
    const scope = await analysisFolder(session);
    if ("status" in scope) return scope;
    const checked = await checkSourcePaths(paths, scope.folder);
    if (checked.isErr()) return refusedOf(checked.error);
    return { analysis: scope.analysis, refs: checked.value };
}

function refusedOf(refused: RefusedSource): ManageSourcesResult {
    return { status: "refused", path: refused.path, reason: describeSourceRule(refused.rule) };
}

/**
 * The approval request of an add: the real path of each item and the copy warning. The grant key is new for each
 * call, thus an `always` reply records a grant that no later call matches, and each add asks the person again.
 */
function addRequest(refs: readonly ItemRef[], warning: string | null): AskRequest {
    const paths = refs.map((ref) => ref.path);
    return {
        title: "Add to the Local files of the project",
        command: `add: ${paths.map(displayPath).join(", ")}`,
        detail: `Each analysis of the project can read these files.${warning === null ? "" : ` ${warning}`}` + " The agent asks again for each add.",
        grantKey: `manage_sources:add:${randomUUIDv7()}`,
    };
}

/** Build the in-process `manage_sources` conversation tool. */
export function createManageSourcesTool(
    opts: ManageSourcesToolOpts = DEFAULT_MANAGE_SOURCES_TOOL_OPTS,
): Tool<{ action: "add" | "list"; paths?: string[] | undefined }, ManageSourcesResult> {
    // The project and the real paths and kinds of each request that the person saw, by the id of the call. The loop asks again
    // at a replay, thus a recovery that runs `execute` in a new process finds the entry of its call. The provider
    // mints the id and each session of the process shares this map, thus an entry also names its project.
    // `copyPaths` is the consent to a copy: the paths that the copy warning of the approved request named.
    const approved = new Map<
        string,
        { readonly projectId: string; readonly refs: readonly { readonly path: string; readonly isDir: boolean }[]; readonly copyPaths: readonly string[] }
    >();
    return defineTool({
        id: "manage_sources",
        description:
            "List or add the Local files of this analysis's project DURING the chat: the folders and the files that each " +
            "analysis of the project reads, at `/project/{sourceId}/{entry}`. The project folder is always one of them, thus its " +
            "files need no add. Use `list` to see the items and their entries; " +
            "`add` to add a folder or a file that the user named (discover candidates with list_launch_dir first). A relative " +
            "path is relative to the folder of the analysis. Each add asks the user, and shows the real path. A path that goes " +
            "through a link, a hidden path, the home folder, and the folders of Inflexa are refused. This tool cannot remove " +
            "an item; only the user can.",
        inputSchema: z.object({
            action: z.enum(["add", "list"]).describe("What to do: add paths to the Local files, or list the items."),
            paths: z
                .array(z.string())
                .max(MAX_ADD_PATHS)
                .optional()
                .describe("Folders or files to add (relative to the folder of the analysis, or absolute). Required for add."),
        }),
        view: {
            input: (input) => input,
            result: (_input, result: ManageSourcesResult) => result,
            error: true,
        },
        // The gate is the rendered length and not a path count, because a count cannot predict it: two absolute
        // paths overrun the cap while five short names fit. Past the cap the harness cuts mid-path and appends its
        // mark, which names a file that does not exist.
        describeCall: ({ action, paths }) => {
            if (paths === undefined || paths.length === 0) return action;
            const listed = `${action} ${paths.join(", ")}`;
            // Code points, which is the unit the harness caps in.
            if (Array.from(listed).length <= DETAIL_MAX_LENGTH) return listed;
            return `${action} ${paths.length} path${paths.length === 1 ? "" : "s"}`;
        },
        // Each add asks, with the real paths. A call that the rules refuse asks nothing, and `execute` adds nothing for
        // it, also when the disk changed since.
        approval: async (input, ctx): Promise<AskRequest | undefined> => {
            if (input.action === "list") return undefined;
            const add = await checkedAdd(input.paths ?? [], ctx.session);
            if ("status" in add) return undefined;
            const paths = add.refs.map((ref) => ref.path);
            const uncopied = listUncopiedItemPaths(add.analysis.projectId, paths).unwrapOr(new Set<string>());
            const warning = await copyWarningOf(paths, opts.copyProbe, uncopied);
            approved.set(ctx.invocationId, {
                projectId: add.analysis.projectId,
                refs: add.refs.map((ref) => ({ path: ref.path, isDir: ref.isDir })),
                copyPaths: warning?.paths ?? [],
            });
            for (const oldest of approved.keys()) {
                if (approved.size <= APPROVED_ADDS_MAX) break;
                approved.delete(oldest);
            }
            return addRequest(add.refs, warning?.text ?? null);
        },
        execute: async (input, ctx): Promise<Result<ManageSourcesResult, ToolError>> => {
            if (input.action === "list") {
                const scope = await analysisFolder(ctx.session);
                if ("status" in scope) return ok(scope);
                const page = listItems(scope.analysis.projectId, { limit: LIST_CAP, offset: 0 });
                if (page.isErr()) return ok({ status: "error" as const, message: `could not read the items: ${page.error.type}` });
                const source = getProjectSource(scope.analysis.projectId);
                if (source.isErr()) return ok({ status: "error" as const, message: `could not read the source: ${source.error.type}` });
                const countsJson = source.value?.countsJson ?? null;
                const notice = linkNoticeOf(countsJson === null ? null : JSON.parseWith(countsJson, passCountsSchema));
                return ok({
                    status: "listed" as const,
                    items: page.value.items.map((row) => ({ path: row.item.path, entry: row.item.entry, isDir: row.item.isDir })),
                    total: page.value.total,
                    notice: notice ?? undefined,
                });
            }

            // The rules run again: the disk can change between the approval and the add. The add takes only the real
            // paths of the request that the person approved for this call, each of the kind that the person saw: a file
            // that became a folder would carry the consent of the file to each file of the folder.
            const add = await checkedAdd(input.paths ?? [], ctx.session);
            const seen = approved.get(ctx.invocationId);
            approved.delete(ctx.invocationId);
            if ("status" in add) return ok(add);
            if (
                seen === undefined ||
                seen.projectId !== add.analysis.projectId ||
                seen.refs.length !== add.refs.length ||
                seen.refs.some((ref, index) => {
                    const now = add.refs[index];
                    return now === undefined || ref.path !== now.path || ref.isDir !== now.isDir;
                })
            ) {
                return ok({ status: "not_approved" as const });
            }
            const added = addItems(add.analysis.projectId, add.refs, randomUUIDv7(), new Set(seen.copyPaths));
            if (added.isErr()) return ok({ status: "error" as const, message: `could not add the items: ${added.error.type}` });
            const sourceId = added.value.sourceId;
            if (sourceId === null) return ok({ status: "error" as const, message: "the add wrote no source" });
            opts.queuePass(sourceId);
            return ok({
                status: "added" as const,
                sourceId,
                items: added.value.items.map((item) => ({ path: item.path, entry: item.entry, isDir: item.isDir })),
            });
        },
    });
}

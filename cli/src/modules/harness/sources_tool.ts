/**
 * manage_sources — an IN-PROCESS conversation-agent tool that lists the sources of the project of the analysis, and
 * attaches a path that the person approves (project-sources, "The agent attaches a source only after the approval of
 * the person"). It detaches nothing: a detach changes what each analysis of the project reads, thus only a person
 * detaches, through `inflexa source rm`, the TUI, or Flamme.
 *
 * Each attach asks the person, also for a path in the folder of the analysis, and the request shows the real path and
 * the copy warning. The source rules run before the request, thus the person never approves a path that the rules
 * refuse. They run again in the attach, and the attach takes only the real paths that the request of its call showed.
 */

import { realpath } from "node:fs/promises";

import { randomUUIDv7 } from "bun";
import { defineTool, scopeResource, DETAIL_MAX_LENGTH, type AgentSession, type AskRequest, type Tool, type ToolError } from "@inflexa-ai/harness";
import { MAX_MOUNTED_SOURCES } from "@inflexa-ai/harness/sandbox/mount-plan.js";
import { ok, type Result } from "neverthrow";
import { z } from "zod";

import { attachSources } from "../../db/primary_mutation.ts";
import { listSourcesOfProject, readSourceCap, refusesSourceCap, type SourceRef } from "../../db/primary_query.ts";
import { resolveAnchor, resolvedPathOrCached } from "../anchor/anchor.ts";
import { findAnalysis } from "../analysis/analysis.ts";
import { SOURCE_CHANNEL } from "../project/project.ts";
import { copyWarningOf, DEFAULT_COPY_PROBE_OPTS, type CopyProbeOpts } from "../staging/clone.ts";
import { describeSourceRule } from "../../api/sources.ts";
import { displayPath } from "../../lib/project_name.ts";
import { checkSourcePaths, type RefusedSource } from "../staging/rules.ts";
import type { Analysis } from "../../types/analysis.ts";

/** The most sources that a list gives the agent. `total` still counts each one. */
const LIST_CAP = 200;

/** A source of the project as reported to the agent. */
type SourceEntry = { readonly path: string; readonly isDir: boolean };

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
    | { readonly status: "too_many_sources"; readonly current: number; readonly requested: number }
    /** The real paths of the attach are not the paths that the person approved for this call: ask again. */
    | { readonly status: "not_approved" }
    | { readonly status: "attached"; readonly attached: readonly SourceEntry[] }
    | { readonly status: "listed"; readonly sources: readonly SourceEntry[]; readonly total: number }
    | { readonly status: "error"; readonly message: string };

/** What the `manage_sources` tool reads and starts beyond SQLite. Tests replace each one. */
export type ManageSourcesToolOpts = {
    readonly copyProbe: CopyProbeOpts;
    /** Queue the pass of an attached source. A runtime that no server holds has no queue, and the next chat open passes it. */
    readonly queuePass: (sourceId: string) => void;
};

/** The production {@link ManageSourcesToolOpts}, with no queue of the passes. */
export const DEFAULT_MANAGE_SOURCES_TOOL_OPTS: ManageSourcesToolOpts = { copyProbe: DEFAULT_COPY_PROBE_OPTS, queuePass: () => undefined };

/** How many approved attaches the tool keeps for their `execute`. A request that the person denied leaves its entry. */
const APPROVED_ATTACHES_MAX = 256;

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

/** The checked sources of an attach, with a relative path joined to the real path of the folder of the analysis, or the outcome that ends the call. */
async function checkedAttach(paths: readonly string[], session: AgentSession): Promise<{ analysis: Analysis; sources: SourceRef[] } | ManageSourcesResult> {
    if (paths.length === 0) return { status: "error", message: "attach requires at least one path" };
    const scope = await analysisFolder(session);
    if ("status" in scope) return scope;
    const checked = await checkSourcePaths(paths, scope.folder);
    if (checked.isErr()) return refusedOf(checked.error);
    // The limit of the project is read before the request, as the rules are, thus the person never approves an
    // attach that the transaction refuses. The transaction reads it again.
    const cap = readSourceCap(
        scope.analysis.projectId,
        checked.value.map((source) => source.path),
    );
    if (cap.isErr()) return { status: "error", message: `could not read the sources of the project: ${cap.error.type}` };
    if (refusesSourceCap(cap.value)) return { status: "too_many_sources", current: cap.value.current, requested: cap.value.requested };
    return { analysis: scope.analysis, sources: checked.value };
}

function refusedOf(refused: RefusedSource): ManageSourcesResult {
    return { status: "refused", path: refused.path, reason: describeSourceRule(refused.rule) };
}

/**
 * The approval request of an attach: the real path of each source and the copy warning. The grant key is new for each
 * call, thus an `always` reply records a grant that no later call matches, and each attach asks the person again.
 */
async function attachRequest(sources: readonly SourceRef[], opts: ManageSourcesToolOpts): Promise<AskRequest> {
    const paths = sources.map((source) => source.path);
    const warning = await copyWarningOf(paths, opts.copyProbe);
    return {
        title: "Attach sources to the project",
        command: `attach: ${paths.map(displayPath).join(", ")}`,
        detail: `Each analysis of the project can read these sources.${warning === null ? "" : ` ${warning}`}` + " The agent asks again for each attach.",
        grantKey: `manage_sources:attach:${randomUUIDv7()}`,
    };
}

/** Build the in-process `manage_sources` conversation tool. */
export function createManageSourcesTool(
    opts: ManageSourcesToolOpts = DEFAULT_MANAGE_SOURCES_TOOL_OPTS,
): Tool<{ action: "attach" | "list"; paths?: string[] | undefined }, ManageSourcesResult> {
    // The project and the real paths of each request that the person saw, by the id of the call. The loop asks again
    // at a replay, thus a recovery that runs `execute` in a new process finds the entry of its call. The provider
    // mints the id and each session of the process shares this map, thus an entry also names its project.
    const approved = new Map<string, { readonly projectId: string; readonly paths: readonly string[] }>();
    return defineTool({
        id: "manage_sources",
        description:
            "List or attach the sources of this analysis's project DURING the chat. A source is a folder or a file that each " +
            "analysis of the project reads. Use `list` to see the sources; `attach` to add a folder or a file that the user " +
            "named (discover candidates with list_launch_dir first). A relative path is relative to the folder of the " +
            "analysis. Each attach asks the user, and shows the real path. A path that goes through a link, a hidden " +
            `path, the home folder, and the folders of Inflexa are refused, and a project holds at most ${MAX_MOUNTED_SOURCES} sources: ` +
            "attach the folder that holds many files. This tool cannot detach a source; only the user can.",
        inputSchema: z.object({
            action: z.enum(["attach", "list"]).describe("What to do: attach paths as sources, or list the sources."),
            paths: z
                .array(z.string())
                .max(MAX_MOUNTED_SOURCES)
                .optional()
                .describe("Folders or files to attach (relative to the folder of the analysis, or absolute). Required for attach."),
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
        // Each attach asks, with the real paths. A call that the rules refuse asks nothing, and `execute` attaches
        // nothing for it, also when the disk changed since.
        approval: async (input, ctx): Promise<AskRequest | undefined> => {
            if (input.action === "list") return undefined;
            const attach = await checkedAttach(input.paths ?? [], ctx.session);
            if ("status" in attach) return undefined;
            approved.set(ctx.invocationId, { projectId: attach.analysis.projectId, paths: attach.sources.map((source) => source.path) });
            for (const oldest of approved.keys()) {
                if (approved.size <= APPROVED_ATTACHES_MAX) break;
                approved.delete(oldest);
            }
            return attachRequest(attach.sources, opts);
        },
        execute: async (input, ctx): Promise<Result<ManageSourcesResult, ToolError>> => {
            if (input.action === "list") {
                const scope = await analysisFolder(ctx.session);
                if ("status" in scope) return ok(scope);
                const page = listSourcesOfProject(scope.analysis.projectId, SOURCE_CHANNEL, { limit: LIST_CAP, offset: 0 });
                if (page.isErr()) return ok({ status: "error" as const, message: `could not read the sources: ${page.error.type}` });
                return ok({
                    status: "listed" as const,
                    sources: page.value.items.map((item) => ({ path: item.source.path, isDir: item.source.isDir })),
                    total: page.value.total,
                });
            }

            // The rules run again: the disk can change between the approval and the attach. The attach takes only the
            // real paths of the request that the person approved for this call.
            const attach = await checkedAttach(input.paths ?? [], ctx.session);
            const seen = approved.get(ctx.invocationId);
            approved.delete(ctx.invocationId);
            if ("status" in attach) return ok(attach);
            const paths = attach.sources.map((source) => source.path);
            if (
                seen === undefined ||
                seen.projectId !== attach.analysis.projectId ||
                seen.paths.length !== paths.length ||
                seen.paths.some((path, index) => path !== paths[index])
            ) {
                return ok({ status: "not_approved" as const });
            }
            const attached = attachSources(attach.analysis.projectId, attach.sources);
            if (attached.isErr()) return ok({ status: "error" as const, message: `could not attach the sources: ${attached.error.type}` });
            if (attached.value.type === "too_many_sources") {
                return ok({ status: "too_many_sources" as const, current: attached.value.current, requested: attached.value.requested });
            }
            for (const source of attached.value.sources) opts.queuePass(source.id);
            return ok({ status: "attached" as const, attached: attached.value.sources.map((source) => ({ path: source.path, isDir: source.isDir })) });
        },
    });
}

/**
 * manage_inputs — an IN-PROCESS conversation-agent tool that adds, removes, and
 * lists an analysis's inputs during a live chat.
 *
 * It must run in-process (not via the `run_inflexa` subprocess) for two reasons the
 * design records: the CLI event `Bus` is in-process only, so a subprocess's
 * `prov.input_added` would never reach the running chat's profile-parity watcher;
 * and provenance is a per-process signed chain guarded by the analysis instance
 * lock, so a second (subprocess) writer would be refused by the lock or fork the
 * chain. Running here, the shared `addInputs`/`removeInput` mutate under the lock the
 * open chat already holds, the recorder appends coherently, and the in-process
 * `prov.input_*` event drives re-profiling for free. The `inputs add`/`remove`
 * subcommands are the TERMINAL surface and are agent-blocked; the agent uses this.
 */

import { realpath } from "node:fs/promises";
import { sep } from "node:path";

import { defineTool, scopeResource, DETAIL_MAX_LENGTH, type AgentSession, type AskRequest, type Tool, type ToolError } from "@inflexa-ai/harness";
import { ok, type Result } from "neverthrow";
import { z } from "zod";

import { listAnalysisInputs } from "../../db/primary_query.ts";
import { pathsExistAsync } from "../../lib/fs.ts";
import { holdsInstanceLock } from "../../lib/lock.ts";
import { resolveAnchor, resolvedPathOrCached } from "../anchor/anchor.ts";
import { addInputs, findAnalysis, removeInput } from "../analysis/analysis.ts";
import { expandAndResolve } from "../../lib/paths.ts";
import { matchInputRefs } from "../analysis/input.ts";
import { workspaceDataDir } from "../analysis/output.ts";
import { probeHardlinks } from "../staging/staging.ts";

const EXISTS_CHECK_WIDTH = 8;

/** A current input as reported to the agent. */
type InputEntry = { readonly path: string; readonly isDir: boolean; readonly anchored: boolean };

/**
 * The tool outcome as data on the ok channel. `no_analysis` means there is no analysis to act
 * on — reached outside an analysis scope, or the scoped analysis row is gone; `no_anchor` means
 * the analysis exists but its home folder could not be located on disk (a moved/deleted anchor —
 * a routine desync, not a fault); `error` is a genuine fault (a DB failure, or a rejected mutation).
 */
type ManageInputsResult =
    | { readonly status: "no_analysis" }
    | { readonly status: "no_anchor" }
    | { readonly status: "not_found"; readonly missing: readonly string[] }
    | { readonly status: "added"; readonly added: readonly string[] }
    | { readonly status: "copy_warning"; readonly warning: string; readonly paths: readonly string[] }
    | { readonly status: "removed"; readonly removed: readonly string[]; readonly notInputs: readonly string[] }
    | { readonly status: "listed"; readonly inputs: readonly InputEntry[] }
    | { readonly status: "error"; readonly message: string };

/** The analysis's anchor/launch folder on disk, or null when it can't be located (moved/deleted anchor). */
function anchorFolder(anchorId: string): Promise<string | null> {
    return resolveAnchor(anchorId).map(resolvedPathOrCached).unwrapOr(null);
}

function askRequest(action: "add" | "remove", analysisId: string, paths: readonly string[]): AskRequest {
    return {
        title: action === "add" ? "Add analysis inputs" : "Remove analysis inputs",
        command: `${action} inputs: ${paths.join(", ")}`,
        detail: `Approving "always" lets the agent ${action} inputs in this analysis without asking each time.`,
        grantKey: `manage_inputs:${action}:${analysisId}`,
    };
}

/** The real path, with each link resolved, or `null` when it does not resolve. */
async function realPathOrNull(path: string): Promise<string | null> {
    return realpath(path).then(
        (real) => real,
        () => null,
    );
}

/**
 * Whether each path is inside the anchor folder, with each link resolved. A file there is already part of the folder of
 * the analysis, for example the output of a GEO download, thus an add of it needs no approval. A link that points out
 * of the folder resolves outside it, thus it still asks.
 */
async function allInsideAnchor(anchor: string, paths: readonly string[]): Promise<boolean> {
    const root = await realPathOrNull(anchor);
    if (root === null) return false;
    const reals = await Promise.all(paths.map((path) => realPathOrNull(path)));
    return reals.every((real) => real !== null && (real === root || real.startsWith(root.endsWith(sep) ? root : root + sep)));
}

/**
 * The paths that an add or a remove would change now, for the approval of the call. A call that changes nothing,
 * that `execute` refuses, or that adds only files of the anchor folder needs no approval. `execute` checks the input
 * again before it changes anything.
 */
async function changedPaths(
    input: { readonly action: "add" | "remove" | "list"; readonly paths?: readonly string[] },
    session: AgentSession,
): Promise<{ readonly analysisId: string; readonly paths: readonly string[] } | undefined> {
    if (input.action === "list") return undefined;
    const analysisId = scopeResource(session.scope).resourceId;
    const paths = input.paths ?? [];
    if (paths.length === 0 || !holdsInstanceLock(analysisId)) return undefined;
    const found = findAnalysis(analysisId);
    if (found.isErr() || !found.value) return undefined;
    const cwd = await anchorFolder(found.value.anchorId);
    if (cwd === null) return undefined;
    if (input.action === "add") {
        const resolved = paths.map((p) => expandAndResolve(cwd, p));
        const exists = await pathsExistAsync(resolved, EXISTS_CHECK_WIDTH);
        if (!exists.every(Boolean) || (await allInsideAnchor(cwd, resolved))) return undefined;
        return { analysisId, paths };
    }
    const current = listAnalysisInputs(analysisId);
    if (current.isErr()) return undefined;
    const { matched } = await matchInputRefs(current.value, paths, cwd);
    return matched.length === 0 ? undefined : { analysisId, paths: matched.map((i) => i.path) };
}

/** What the `manage_inputs` tool changes. Tests replace each one. */
export type ManageInputsToolOpts = {
    /** Remove one input ref and record the removal in the provenance chain. */
    readonly removeInput: typeof removeInput;
};

/** The production {@link ManageInputsToolOpts}. */
export const DEFAULT_MANAGE_INPUTS_TOOL_OPTS: ManageInputsToolOpts = { removeInput };

/** Build the in-process `manage_inputs` conversation tool. */
export function createManageInputsTool(
    opts: ManageInputsToolOpts = DEFAULT_MANAGE_INPUTS_TOOL_OPTS,
): Tool<{ action: "add" | "remove" | "list"; paths?: string[] | undefined; allowCopy?: boolean | undefined }, ManageInputsResult> {
    return defineTool({
        id: "manage_inputs",
        description:
            "Add, remove, or list this analysis's input files DURING the chat. Use `add` to register files the user " +
            "wants analyzed (discover candidates with list_launch_dir first); `remove` to drop inputs; `list` to see the " +
            "current inputs. Adding verifies each path EXISTS on disk and rejects a name that does not, so do not invent " +
            "filenames — add only files you have confirmed. When staging would have to COPY the files into the analysis " +
            "folder, an add returns `copy_warning` and adds nothing: tell the user the warning and ask; add again with " +
            "`allowCopy: true` only when the user accepts the copy. Removing matches the current input set (a file already deleted " +
            "from disk can still be removed). Adds and removes ask the user to confirm. This registers inputs so the " +
            "analysis re-profiles them; it does not stage or run anything itself.",
        inputSchema: z.object({
            action: z.enum(["add", "remove", "list"]).describe("What to do: add files as inputs, remove current inputs, or list current inputs."),
            paths: z
                .array(z.string())
                .optional()
                .describe("Files to add or remove (relative to the launch folder, or absolute). Required for add/remove; ignored for list."),
            allowCopy: z.boolean().optional().describe("Add even when staging must copy the files. Set it only after the user accepted the copy."),
        }),
        view: {
            input: (input) => input,
            result: (_input, result: ManageInputsResult) => result,
            error: true,
        },
        // `paths` is optional in the schema and necessary only for add and remove,
        // thus the hook tolerates its absence rather than an assumption of it.
        //
        // The gate is the rendered length and not a path count, because a count
        // cannot predict it: two absolute paths overrun the cap while five short
        // names fit. Past the cap the harness cuts mid-path and appends its mark,
        // which names a file that does not exist. A count states the same fact and
        // states it truthfully.
        describeCall: ({ action, paths }) => {
            if (paths === undefined || paths.length === 0) return action;
            const listed = `${action} ${paths.join(", ")}`;
            // Code points, which is the unit the harness caps in.
            if (Array.from(listed).length <= DETAIL_MAX_LENGTH) return listed;
            return `${action} ${paths.length} path${paths.length === 1 ? "" : "s"}`;
        },
        // The loop asks the user before an add or a remove runs, with the paths that it changes.
        approval: async (input, ctx): Promise<AskRequest | undefined> => {
            if (input.action === "list") return undefined;
            const change = await changedPaths(input, ctx.session);
            return change === undefined ? undefined : askRequest(input.action, change.analysisId, change.paths);
        },
        execute: async (input, ctx): Promise<Result<ManageInputsResult, ToolError>> => {
            const analysisId = scopeResource(ctx.session.scope).resourceId;

            // Keep the three ways this can miss distinct: a real DB fault is an `error` (not a
            // silently-degraded `no_anchor`); a vanished analysis row is `no_analysis` (nothing to act
            // on); only an anchor folder that cannot be located on disk is `no_anchor`.
            const found = findAnalysis(analysisId);
            if (found.isErr()) return ok({ status: "error" as const, message: `could not load the analysis: ${found.error.type}` });
            if (!found.value) return ok({ status: "no_analysis" as const });
            const cwd = await anchorFolder(found.value.anchorId);
            if (cwd === null) return ok({ status: "no_anchor" as const });

            if (input.action === "list") {
                const inputs = listAnalysisInputs(analysisId);
                if (inputs.isErr()) return ok({ status: "error" as const, message: `could not read inputs: ${inputs.error.type}` });
                return ok({
                    status: "listed" as const,
                    inputs: inputs.value.map((i) => ({ path: i.path, isDir: i.isDir, anchored: i.anchorId !== null })),
                });
            }

            const paths = input.paths ?? [];
            if (paths.length === 0) return ok({ status: "error" as const, message: `${input.action} requires at least one path` });

            // Defense-in-depth for the single-writer provenance invariant: a mutation must run
            // in the process that holds the analysis lock. The conversation agent is hosted by the open
            // chat, which holds it — but assert rather than assume, so this tool can never append the
            // signed provenance chain from a process that does not own it.
            if (!holdsInstanceLock(analysisId)) {
                return ok({
                    status: "error" as const,
                    message: "this analysis is not held by the current process — input changes must run inside the open chat",
                });
            }

            if (input.action === "add") {
                // Pre-check existence for a precise, path-named message before mutating. `addInputs`
                // re-validates authoritatively (via classifyInputPath) — this only sharpens the error.
                const exists = await pathsExistAsync(
                    paths.map((p) => expandAndResolve(cwd, p)),
                    EXISTS_CHECK_WIDTH,
                );
                const missing = paths.filter((_, i) => !exists[i]);
                if (missing.length > 0) return ok({ status: "not_found" as const, missing });

                if (input.allowCopy !== true) {
                    const dataDir = await workspaceDataDir(found.value).unwrapOr(null);
                    const warning =
                        dataDir === null
                            ? null
                            : await probeHardlinks(
                                  paths.map((p) => expandAndResolve(cwd, p)),
                                  dataDir,
                              );
                    if (warning !== null) return ok({ status: "copy_warning" as const, warning, paths });
                }

                const added = await addInputs(analysisId, paths, cwd);
                if (added.isErr()) {
                    const e = added.error;
                    if (e.type === "query_failed" && e.op === "classifyInputPath:notFound") return ok({ status: "not_found" as const, missing: paths });
                    return ok({ status: "error" as const, message: `could not add inputs: ${e.type}` });
                }
                return ok({ status: "added" as const, added: added.value.map((i) => i.path) });
            }

            // action === "remove"
            const current = listAnalysisInputs(analysisId);
            if (current.isErr()) return ok({ status: "error" as const, message: `could not read inputs: ${current.error.type}` });
            const { matched, notInputs } = await matchInputRefs(current.value, paths, cwd);
            if (matched.length === 0) return ok({ status: "removed" as const, removed: [], notInputs });

            const removed: string[] = [];
            const failed: string[] = [];
            const errorTypes = new Set<string>();
            // Each input is independent, thus a failed removal does not stop the removals after it.
            for (const target of matched) {
                const r = opts.removeInput(target);
                if (r.isErr()) {
                    failed.push(target.path);
                    errorTypes.add(r.error.type);
                } else if (r.value !== null) removed.push(target.path);
            }
            if (failed.length > 0) {
                // Each removal that landed already emitted prov.input_removed, thus the agent must see the
                // remove partially applied instead of reading it as a clean no-op.
                const done = removed.length > 0 ? ` (removed: ${removed.join(", ")})` : "";
                return ok({ status: "error" as const, message: `could not remove ${failed.join(", ")}: ${[...errorTypes].join(", ")}${done}` });
            }
            return ok({ status: "removed" as const, removed, notInputs });
        },
    });
}

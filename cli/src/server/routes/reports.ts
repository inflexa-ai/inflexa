import { realpath } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";

import { reportSessionDir, type AgentSession, type CoreRuntime } from "@inflexa-ai/harness";
import { writeFileWithinRoot } from "@inflexa-ai/harness/lib/fs-helpers.js";
import { isAbsent } from "@inflexa-ai/harness/lib/fs-result.js";
import { Hono, type Context } from "hono";
import { err, ok, ResultAsync, type Result } from "neverthrow";
import { z } from "zod";

import type { ExportReportResult, ReportDraftView, ReportRecordedView } from "../../api/reports.ts";
import { getAnalysis } from "../../db/primary_query.ts";
import { isOnThisMachine } from "../../lib/paths.ts";
import { workspaceRootForAnalysisId } from "../../modules/analysis/output.ts";
import { writePreview } from "../../modules/harness/artifact_open.ts";
import { buildChatSession } from "../../modules/harness/turn.ts";
import type { ServerBoot } from "../boot.ts";
import { absolutePath, apiError, holdConnection, internalError, isSafeId, readBody, requireRuntime, type ServerEnv } from "../http.ts";

const exportBody = z
    .object({
        format: z.enum(["html", "docx"]),
        draft: z.boolean().optional(),
        output: absolutePath.refine(isOnThisMachine, "The path must be on a drive of this machine.").optional(),
        preview: z.boolean().optional(),
    })
    .refine(({ output, preview }) => output === undefined || preview !== true, "A preview has no output path.");

/** The part of the runtime handle that the report routes read. A test gives a handle with that member. */
type ReportRuntime = { readonly reports: Pick<CoreRuntime["reports"], "draftView" | "versionView" | "html" | "docx"> };

/**
 * The routes under `{A}/report-sessions/:threadId`: the views of the last finished draft and of the recorded version for
 * a web client, and the export that writes one of them as one HTML file or one Word file. Each reads the harness runtime.
 */
export function reportRoutes<R extends ReportRuntime>(boot: ServerBoot<R>): Hono<ServerEnv<R>> {
    const routes = new Hono<ServerEnv<R>>();
    const runtime = requireRuntime(boot);

    routes.get("/:threadId/view", runtime, async (c) => {
        holdConnection(c);
        const draft = await finishedDraft(c, c.get("runtime").reports, c.req.param("analysisId") ?? "", c.req.param("threadId"));
        return draft.match(
            (view) => c.json(view),
            (response) => response,
        );
    });

    routes.get("/:threadId/recorded", runtime, async (c) => {
        holdConnection(c);
        const recorded = await recordedVersion(c, c.get("runtime").reports, c.req.param("analysisId") ?? "", c.req.param("threadId"));
        return recorded.match(
            (version) => c.json(version),
            (response) => response,
        );
    });

    routes.post("/:threadId/export", runtime, async (c) => {
        const body = await readBody(c, exportBody);
        if (body.isErr()) return body.error;
        const { format, draft, output, preview } = body.value;
        const analysisId = c.req.param("analysisId") ?? "";
        const threadId = c.req.param("threadId");
        const { reports } = c.get("runtime");
        holdConnection(c);
        const read =
            draft === true
                ? await finishedDraft(c, reports, analysisId, threadId)
                : (await recordedVersion(c, reports, analysisId, threadId)).map(({ view }) => ({ view, current: true }));
        if (read.isErr()) return read.error;
        const { view, current } = read.value;

        const file = await reports[format](view);
        if (file.isErr()) return internalError(c, file.error, "draw a picture of the report");
        const name = `report.${format}`;
        if (preview === true) {
            const path = await writePreview(name, file.value);
            return path === null
                ? apiError(c, "internal_error", "Could not write the preview of the report.")
                : c.json({ path, current } satisfies ExportReportResult);
        }

        const root = await workspaceRootForAnalysisId(analysisId);
        if (root.isErr()) {
            return root.error.type === "workspace_unavailable"
                ? apiError(c, "conflict", `The output folder is not available: ${root.error.message}`)
                : internalError(c, root.error, "locate the workspace");
        }
        const path = resolve(output ?? join(root.value, reportSessionDir(threadId), name));
        const write = targetOf(path, root.value).then((target) => writeFileWithinRoot(target.confinement, target.path, file.value));
        return (await ResultAsync.fromPromise(write, (cause) => cause)).match(
            () => c.json({ path, current } satisfies ExportReportResult),
            (cause) => internalError(c, cause, `write the report to ${path}`),
        );
    });

    return routes;
}

/**
 * The path that a write of `path` opens, and the folder that it must stay in. An agent writes in the workspace, thus a write
 * there stays in the real workspace and refuses each link below it. The person names each other folder. A folder can have a
 * second name (a link, or a different case), thus the real path decides: the write goes below the real path of the highest
 * folder of `path` that is in the workspace.
 */
async function targetOf(path: string, root: string): Promise<{ readonly confinement: string; readonly path: string }> {
    let target = { confinement: dirname(path), path };
    const workspace = await realpath(root).catch((cause: unknown) => {
        if (isAbsent(cause)) return null;
        throw cause;
    });
    // No agent wrote in a workspace that does not exist yet, thus it holds no link.
    if (workspace === null) return target;
    for (let folder = dirname(path); folder !== dirname(folder); folder = dirname(folder)) {
        const real = await realpath(folder).catch(() => null);
        if (real !== null && (real === workspace || real.startsWith(workspace + sep)))
            target = { confinement: workspace, path: join(real, relative(folder, path)) };
    }
    return target;
}

type Read<T> = Promise<Result<T, Response>>;

/** The last finished draft of a report session. The error channel holds the response to send. */
async function finishedDraft(c: Context, reports: ReportRuntime["reports"], analysisId: string, threadId: string): Read<ReportDraftView> {
    const session = sessionOf(c, analysisId, threadId);
    if (session.isErr()) return err(session.error);
    const read = await reports.draftView(session.value);
    if (read.isErr()) return err(internalError(c, read.error.detail, "read the report"));
    return read.value === null ? err(noDraft(c)) : ok(read.value);
}

/** The recorded version of a report session, which never changes under its view. */
async function recordedVersion(c: Context, reports: ReportRuntime["reports"], analysisId: string, threadId: string): Read<ReportRecordedView> {
    const session = sessionOf(c, analysisId, threadId);
    if (session.isErr()) return err(session.error);
    const read = await reports.versionView(session.value);
    if (read.isErr()) return err(internalError(c, read.error.detail, "read the report"));
    return read.value === null ? err(apiError(c, "not_found", "This report has no recorded version yet. Export its draft instead.")) : ok(read.value);
}

/** The session of the read of one report thread, with no agent behind it. */
function sessionOf(c: Context, analysisId: string, threadId: string): Result<AgentSession, Response> {
    if (!isSafeId(threadId)) return err(noDraft(c));
    const analysis = getAnalysis(analysisId);
    if (analysis.isErr()) return err(internalError(c, analysis.error, "read the analysis"));
    if (analysis.value === null) return err(apiError(c, "not_found", "Analysis not found."));
    return ok({
        ...buildChatSession(analysisId, analysis.value.projectId, threadId),
        provenance: { agentId: "report-export", callPath: ["report-export"] },
    });
}

function noDraft(c: Context): Response {
    return apiError(c, "not_found", "This report has no finished draft yet.");
}

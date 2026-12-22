import type { ResultAsync } from "neverthrow";

import type { ExportReportRequest, ExportReportResult } from "../api/reports.ts";
import { DEFAULT_CLIENT_OPTS, request, type ClientError, type ClientOpts } from "./api.ts";

/**
 * `POST {A}/report-sessions/:threadId/export`: write the recorded version of a report, or its last finished draft, as a
 * file. 404 `not_found` when the session holds no such report, 409 `conflict` when the workspace folder is not available.
 */
export function exportReport(
    analysisId: string,
    threadId: string,
    body: ExportReportRequest,
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<ExportReportResult, ClientError> {
    return request<ExportReportResult>(
        "POST",
        `/api/v1/analyses/${encodeURIComponent(analysisId)}/report-sessions/${encodeURIComponent(threadId)}/export`,
        { body },
        opts,
    );
}

/** {@link exportReport} for the machine of the person to open: a private HTML file of the last finished draft. */
export function previewReport(analysisId: string, threadId: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<ExportReportResult, ClientError> {
    return exportReport(analysisId, threadId, { format: "html", draft: true, preview: true }, opts);
}

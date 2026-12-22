import type { ReportView } from "@inflexa-ai/harness/contracts/report-view.js";

/** The file formats of a report: one HTML file with no script, or one Word file. */
export type ReportFormat = "html" | "docx";

/**
 * The body of `GET {A}/report-sessions/:threadId/view`: the last finished draft of a report. `current` is false when the
 * agent changed the draft after this view.
 */
export type ReportDraftView = { view: ReportView; current: boolean };

/** The body of `GET {A}/report-sessions/:threadId/recorded`: the recorded version of a report, which never changes. */
export type ReportRecordedView = { view: ReportView; versionId: string };

/**
 * The body of `POST {A}/report-sessions/:threadId/export`. The export writes the recorded version, or the last finished
 * draft with `draft`. The file goes into the folder of the report session in the workspace as `report.html` or
 * `report.docx`. `output` is an absolute file path in place of it. `preview` writes a private copy for the machine of the
 * person to open, which no agent can change.
 */
export type ExportReportRequest = { format: ReportFormat; draft?: boolean; output?: string; preview?: boolean };

/**
 * The response of `POST {A}/report-sessions/:threadId/export`: where the file landed, and `current` as in
 * {@link ReportDraftView}. A recorded version does not change, thus its `current` is always true.
 */
export type ExportReportResult = { path: string; current: boolean };

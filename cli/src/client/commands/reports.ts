import { resolve } from "node:path";

import type { ReportFormat } from "../../api/reports.ts";
import { MAX_PER_PAGE } from "../../api/common.ts";
import { fail } from "../../lib/cli.ts";
import { describeClientError, DEFAULT_CLIENT_OPTS, type ClientError, type ClientOpts } from "../api.ts";
import { fetchThreads } from "../conversation.ts";
import { exportReport } from "../reports.ts";

/** The analysis whose report the command exports: the id for the route, the name for the output. */
type ReportAnalysis = { id: string; name: string };

function failClient(e: ClientError): never {
    return fail(describeClientError(e));
}

/**
 * `inflexa report export <analysis> [--report <id>] [--format html|docx] [--draft] [--output <file>]` — the server writes
 * the recorded version of the report, or its last finished draft with `--draft`. By default the file goes into the folder of the report session in the workspace.
 * `--output <file>` is relative to the working folder of this command.
 */
export async function reportExport(
    analysis: ReportAnalysis,
    flags: { report?: string; format?: string; draft?: boolean; output?: string },
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): Promise<void> {
    const format = parseFormat(flags.format ?? "html");
    const threadId = flags.report ?? (await onlyReportOf(analysis, opts));
    const draft = flags.draft === true ? { draft: true } : {};
    const output = flags.output === undefined ? {} : { output: resolve(process.cwd(), flags.output) };
    const exported = (await exportReport(analysis.id, threadId, { format, ...draft, ...output }, opts)).match((v) => v, failClient);
    console.log(`Wrote the report to ${exported.path}`);
    if (!exported.current) console.log("The agent changed the report after this draft. Export it again when the agent finishes.");
}

function parseFormat(flag: string): ReportFormat {
    const format = flag.toLowerCase();
    if (format === "html" || format === "docx") return format;
    return fail(`Unknown format "${flag}". Use "html" or "docx".`);
}

/** The one report of the analysis. With more than one, the command names each and stops, because a guess exports the wrong report. */
async function onlyReportOf(analysis: ReportAnalysis, opts: ClientOpts): Promise<string> {
    const { threads } = (await fetchThreads(analysis.id, { type: "report" }, { page: 0, perPage: MAX_PER_PAGE }, opts)).match((v) => v, failClient);
    const [only, ...others] = threads;
    if (only === undefined) return fail(`"${analysis.name}" has no report. Ask the agent to start one.`);
    if (others.length === 0) return only.id;
    return fail(
        [`"${analysis.name}" has more than one report. Name one with --report:`, ...threads.map((t) => `  ${t.id}  ${t.title ?? "Untitled report"}`)].join(
            "\n",
        ),
    );
}

/** The rows of the CSV file that a chart of the chat draws. */

import { err, type Result } from "neverthrow";

import type { AgentSession } from "../../auth/types.js";
import type { WorkspaceFilesystem } from "../../workspace/filesystem.js";
import { validatePath } from "../lib/path-validation.js";
import { readTableRows, type TableRows } from "../script/file-tools.js";

/** A scatter of 40,000 rows can pass the memory of a decode worker. */
export const PICTURE_ROW_LIMIT = 20_000;

/** The first rows of one CSV file of the session, up to the limit. The error is a sentence for the reader of a refusal. */
export async function readChartTable(args: {
    readonly workspaceFs: WorkspaceFilesystem;
    readonly session: AgentSession;
    readonly path: string;
    readonly columns: readonly string[] | undefined;
    readonly signal: AbortSignal | undefined;
}): Promise<Result<TableRows, string>> {
    const { path } = args;
    if (validatePath(path) !== null) return err(`${path} is not an analysis-rooted path`);
    if (!path.toLowerCase().endsWith(".csv")) return err(`${path} is not a CSV file, and the chat draws a chart from a CSV file only`);
    return readTableRows({ ...args, limit: PICTURE_ROW_LIMIT, tooLarge: "make a smaller CSV with run_script" });
}

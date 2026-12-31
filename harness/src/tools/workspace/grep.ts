/**
 * grep tool — pattern search over the workspace read seam.
 *
 * Dependency-bearing factory (see the harness-durable-runtime spec): captures the `WorkspaceFilesystem`.
 * JS implementation over the recursive listing and the first bytes of each file — no ripgrep binary required.
 * Expected outcomes are data variants: no matches → `no_matches`; over the match cap →
 * `truncated`; a search of a folder that reached a limit, or whose files changed under it → `incomplete`; missing path → `not_found`;
 * escape attempt → `out_of_scope`. Only unexpected I/O failures throw.
 */

import { errorMessageOf } from "../../lib/thrown.js";
import { textOf } from "../../lib/unknown-text.js";
import { posix as posixPath } from "node:path";

import { ok, type Result } from "neverthrow";
import { presentAt } from "../../lib/present.js";
import { cutText, splitLines } from "../../lib/text.js";
import { z } from "zod";

import { defineTool, withToolCallRecord, type Tool, type ToolError, type WithToolCallRecord } from "../define-tool.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { type WorkspaceRead, type WorkspaceReadLineage, workspaceReadOf, type WorkspaceReadRecord } from "../../provenance/workspace-reads.js";
import { readPartOf, type WorkspaceFilesystem } from "../../workspace/filesystem.js";
import type { FromAnalysis, ReadableFile } from "../../workspace/read-access.js";

const DEFAULT_MAX_MATCHES = 50;
const DEFAULT_MAX_MATCH_BYTES = 512;
/** Files larger than this aren't grepped — keeps a stray binary blob from blocking the seam. */
const MAX_GREP_FILE_BYTES = 1024 * 1024;
/** The files that one step of a search reads. Between two steps the search can stop. */
const FILES_PER_STEP = 100;

/** What ends the search of a folder. A host can hold a drive of any size, and it can read it from a remote storage. */
export type GrepLimits = { readonly maxFiles: number; readonly maxBytes: number; readonly maxMs: number };

export const DEFAULT_GREP_LIMITS: GrepLimits = { maxFiles: 5000, maxBytes: 256 * 1024 * 1024, maxMs: 30_000 };

const GrepInputSchema = z.object({
    pattern: z
        .string()
        .min(1)
        .describe(
            "JavaScript regular expression, tested against each line separately. It matches anywhere in the line " +
                "unless you add `^` or `$`; case-sensitive unless `ignoreCase` is true.",
        ),
    path: z.string().min(1).describe("Workspace path to a file or directory. Directories are searched recursively."),
    ignoreCase: z.boolean().optional().describe("Case-insensitive match. Defaults to false."),
});

type Match = {
    readonly file: string;
    readonly line: number;
    readonly preview: string;
};

type GrepOutput =
    | { status: "invalid_pattern"; pattern: string; error: string }
    | { status: "out_of_scope"; path: string }
    | { status: "not_found"; path: string }
    /** Something writes the file now. */
    | { status: "changed"; path: string; next: string }
    | { status: "no_matches"; path: string; pattern: string }
    | {
          status: "truncated";
          path: string;
          pattern: string;
          matches: Match[];
          cap: { maxMatches: number; maxBytesPerLine: number };
          fromAnalysis?: FromAnalysis;
      }
    | {
          /** The search did not read each file of the folder, thus a file with no match here can hold one. */
          status: "incomplete";
          path: string;
          pattern: string;
          matches: Match[];
          reason: string;
          searchedFiles: number;
          next: string;
          fromAnalysis?: FromAnalysis;
      }
    | { status: "ok"; path: string; pattern: string; matches: Match[]; fromAnalysis?: FromAnalysis };

/** `path` is the file as the caller names it, below the path of the call. */
type Candidate = { readonly path: string; readonly file: ReadableFile };

const CONTINUE_SEARCH =
    "Search a narrower path: a subfolder, or one file that list_files or workspace_search names. A script in a sandbox can search the whole folder.";

const SEARCH_AGAIN = "Search these paths again when the change ended.";

/** The paths that a search names when it could not read them. */
const MAX_MISSED_NAMES = 3;

type GrepToolOutput = GrepOutput | WithToolCallRecord<GrepOutput, WorkspaceReadRecord>;

/** `lineage` records each file whose lines the result returns in the lineage of a step. */
export function createGrepTool(
    fs: WorkspaceFilesystem,
    workingDir?: string,
    lineage?: WorkspaceReadLineage,
    limits: GrepLimits = DEFAULT_GREP_LIMITS,
): Tool<z.infer<typeof GrepInputSchema>, GrepToolOutput> {
    return defineTool({
        id: "grep",
        concurrent: true,
        description:
            "Regex search over the text files of the workspace (project files, prior runs, step " +
            "outputs, summaries, syntheses). It reads the workspace directly and runs no sandbox command. Pass a file or a " +
            "directory path; directories are searched recursively. Results are " +
            `capped at ${DEFAULT_MAX_MATCHES} matches, and each preview at ${DEFAULT_MAX_MATCH_BYTES} characters of its line. ` +
            `Only the first ${MAX_GREP_FILE_BYTES / (1024 * 1024)} MiB of each file is searched, and a file with a NUL byte ` +
            "in its first KiB is skipped as binary. A `truncated` status means the match cap or the file cap cut the search; " +
            "narrow your path or pattern. A search of a directory stops at " +
            `${limits.maxFiles} files, ${limits.maxBytes / (1024 * 1024)} MiB of read bytes, or ${limits.maxMs / 1000} seconds: its status is then \`incomplete\`, ` +
            "and the files after that point are not searched. No matches, missing paths, and out-of-scope paths return data variants, not errors." +
            " A relative path resolves against your working directory; a file that you did not make in this step has an absolute '/<analysisId>/...' path.",
        inputSchema: GrepInputSchema,
        view: {
            input: (input) => input,
            error: true,
        },
        // Both fields, because either alone loses the call: the same pattern over
        // two trees and two patterns over one tree are both ordinary sequences.
        describeCall: ({ pattern, path }) => `${pattern} in ${path}`,
        foldCallRecord: lineage === undefined ? undefined : (record: WorkspaceReadRecord) => lineage.track(record.reads),
        execute: async ({ pattern, path, ignoreCase }, ctx): Promise<Result<GrepToolOutput, ToolError>> => {
            let regex: RegExp;
            try {
                // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the caller-supplied grep pattern is the tool's input; the dynamic form is the feature, and an invalid pattern is the handled error below.
                regex = new RegExp(pattern, ignoreCase === true ? "i" : "");
            } catch (err) {
                return ok({
                    status: "invalid_pattern" as const,
                    pattern,
                    error: errorMessageOf(err) ?? textOf(err),
                });
            }

            const { session } = ctx;
            const found = unwrapOrThrow(await fs.readAccess.find(session, path, { workingDir }));
            if (found.kind === "out_of_scope") return ok({ status: "out_of_scope", path });
            if (found.kind === "not_found") return ok({ status: "not_found", path });

            const matches: Match[] = [];
            const reads: WorkspaceRead[] = [];
            const deadline = Date.now() + limits.maxMs;
            let truncated = false;
            let searchedFiles = 0;
            let readBytes = 0;
            let stoppedAt: string | undefined;
            /** Why the last file that gave no bytes gave none. */
            let unread: "not_found" | "out_of_scope" | "changed" | undefined;
            /** The files that changed again while the search read them, and the folders that the host refused after the search found them. */
            const missed: string[] = [];
            /** True when no further file can add to the answer. */
            const isOver = (): boolean => stoppedAt !== undefined || matches.length >= DEFAULT_MAX_MATCHES;

            function searchText(bytes: Buffer, { target, size, version }: ReadableFile, file: string): void {
                if (looksBinary(bytes)) return;
                const whole = bytes.length === size;
                if (!whole) truncated = true;
                const before = matches.length;
                for (const [index, line] of splitLines(bytes.toString("utf8")).entries()) {
                    if (matches.length >= DEFAULT_MAX_MATCHES) {
                        truncated = true;
                        break;
                    }
                    if (!regex.test(line)) continue;
                    matches.push({ file, line: index + 1, preview: cutText(line, DEFAULT_MAX_MATCH_BYTES) });
                }
                if (matches.length > before) reads.push(workspaceReadOf({ target, version, size, part: readPartOf(bytes, 0, size) }, whole));
            }

            /** The next files inside the limits, or the limit that stops the search. */
            function nextStep(candidates: readonly Candidate[]): readonly Candidate[] | string {
                if (searchedFiles >= limits.maxFiles) return `${limits.maxFiles} files`;
                if (Date.now() >= deadline) return `${limits.maxMs / 1000} seconds`;
                const step: Candidate[] = [];
                for (const candidate of candidates.slice(0, Math.min(FILES_PER_STEP, limits.maxFiles - searchedFiles))) {
                    const bytes = Math.min(candidate.file.size, MAX_GREP_FILE_BYTES);
                    if (readBytes + bytes > limits.maxBytes) break;
                    readBytes += bytes;
                    step.push(candidate);
                }
                return step.length === 0 ? `${limits.maxBytes / (1024 * 1024)} MiB of read bytes` : step;
            }

            async function searchAll(candidates: readonly Candidate[]): Promise<void> {
                let at = 0;
                while (at < candidates.length && stoppedAt === undefined) {
                    if (matches.length >= DEFAULT_MAX_MATCHES) {
                        truncated = true;
                        return;
                    }
                    ctx.signal.throwIfAborted();
                    const step = nextStep(candidates.slice(at, at + FILES_PER_STEP));
                    if (typeof step === "string") {
                        stoppedAt = step;
                        return;
                    }
                    const outcomes = await fs.readAccess.firstBytes(
                        session,
                        step.map(({ file }) => file),
                        MAX_GREP_FILE_BYTES,
                        (bytes, file, index) => searchText(bytes, file, presentAt(step, index, "a file of the step").path),
                    );
                    for (const [index, outcome] of outcomes.entries()) {
                        if (outcome.kind === "failed") throw new Error("a file could not be read", { cause: outcome.error });
                        // A link that the host refuses and a file that went away hold nothing for this search.
                        if (outcome.kind !== "ok") unread = outcome.kind;
                        if (outcome.kind === "changed") missed.push(presentAt(step, index, "a file of the step").path);
                    }
                    at += step.length;
                    searchedFiles += outcomes.filter((outcome) => outcome.kind === "ok").length;
                }
            }

            async function searchFolder(folder: string): Promise<void> {
                let cursor: string | null = null;
                do {
                    if (Date.now() >= deadline) {
                        stoppedAt = `${limits.maxMs / 1000} seconds`;
                        return;
                    }
                    const listed: Awaited<ReturnType<WorkspaceFilesystem["list"]>> = await fs.list({
                        session,
                        path: folder,
                        workingDir,
                        recursive: true,
                        cursor,
                    });
                    const listing = unwrapOrThrow(listed);
                    if (listing.kind !== "ok") {
                        if (listing.kind === "out_of_scope") missed.push(folder);
                        return;
                    }
                    await searchAll(
                        listing.entries.flatMap((entry) => (entry.type === "file" ? [{ path: posixPath.join(folder, entry.name), file: entry.file }] : [])),
                    );
                    cursor = listing.nextCursor;
                } while (cursor !== null && !isOver());
                if (cursor !== null && matches.length >= DEFAULT_MAX_MATCHES) truncated = true;
            }

            if (found.kind === "file") {
                await searchAll([{ path, file: found.file }]);
                if (unread === "changed")
                    return ok({ status: "changed", path, next: "The file changes while it is read. Search it again when its writer ended." });
                if (unread === "out_of_scope") return ok({ status: "out_of_scope", path });
                if (unread === "not_found") return ok({ status: "not_found", path });
            } else if (found.target !== undefined) {
                await searchFolder(path);
                if (searchedFiles === 0 && missed.includes(path)) return ok({ status: "out_of_scope", path });
            } else {
                // `/project` lists the index roots, and each one is a folder of its own.
                const indexRoots = unwrapOrThrow(await fs.list({ session, path }));
                for (const { name } of indexRoots.kind === "ok" ? indexRoots.entries : []) {
                    if (isOver()) {
                        truncated = true;
                        break;
                    }
                    await searchFolder(posixPath.join(path, name));
                }
            }

            const target = found.kind === "file" ? found.file.target : found.target;
            const result = { path, pattern, matches, fromAnalysis: target?.fromAnalysis };
            const outputOf = (): GrepOutput => {
                if (stoppedAt !== undefined || missed.length > 0) {
                    const rest = missed.length > MAX_MISSED_NAMES ? `, and ${missed.length - MAX_MISSED_NAMES} more` : "";
                    const reason = [
                        ...(stoppedAt === undefined ? [] : [`the search stopped at its limit of ${stoppedAt}`]),
                        ...(missed.length === 0
                            ? []
                            : [`it could not read ${missed.slice(0, MAX_MISSED_NAMES).join(", ")}${rest}, because of a change during the search`]),
                    ].join(", and ");
                    return { ...result, status: "incomplete", reason, searchedFiles, next: stoppedAt === undefined ? SEARCH_AGAIN : CONTINUE_SEARCH };
                }
                if (matches.length === 0) return { status: "no_matches", path, pattern };
                if (!truncated) return { ...result, status: "ok" };
                return { ...result, status: "truncated", cap: { maxMatches: DEFAULT_MAX_MATCHES, maxBytesPerLine: DEFAULT_MAX_MATCH_BYTES } };
            };
            const output = outputOf();
            return ok(reads.length === 0 ? output : withToolCallRecord(output, { reads }));
        },
    });
}

/** Quick binary heuristic — skip files with NULs in the first kibibyte. */
function looksBinary(buf: Buffer): boolean {
    const probe = buf.subarray(0, Math.min(buf.length, 1024));
    return probe.includes(0);
}

/** Exposed for tests — the caps `grep` enforces. */
export const GREP_LIMITS = {
    DEFAULT_MAX_MATCHES,
    DEFAULT_MAX_MATCH_BYTES,
    MAX_GREP_FILE_BYTES,
} as const;

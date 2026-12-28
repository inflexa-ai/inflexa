import { randomUUIDv7 } from "bun";
import { chmod, mkdir, readdir, rm, stat } from "node:fs/promises";
import { basename, dirname, extname, join, posix } from "node:path";
import { makeLocalAuth, type AgentSession, type ProjectView, type ResolveProjectView } from "@inflexa-ai/harness";
import { validatePath } from "@inflexa-ai/harness/tools/lib/path-validation";
import { openBelow, type OpenedBelow } from "@inflexa-ai/harness/workspace/confined-open.js";
import { hostDirectoryOf } from "@inflexa-ai/harness/workspace/disk-roots.js";
import { createReadAccess, type ReadAccess, type ReadTarget } from "@inflexa-ai/harness/workspace/read-access.js";
import { err, ok, type Result, type ResultAsync } from "neverthrow";

import type { DbError } from "../../db/errors.ts";
import { getAnalysis, getItemOfRecordPath, listItemsOfRecordPaths, type LiveItem } from "../../db/primary_query.ts";
import { env } from "../../lib/env.ts";
import { mkdirResultAsync, pathExistsAsync, writeFileResultAsync } from "../../lib/fs.ts";
import { getLogger, harnessLogger } from "../../lib/log.ts";
import { pinnedFolder } from "../../lib/paths.ts";
import { ASCII_DIGITS, ASCII_LOWERCASE, ASCII_UPPERCASE } from "../../lib/text.ts";
import { workspaceRootForAnalysisId } from "../analysis/output.ts";
import { resolveWorkspaceRootPort } from "../project/legacy_inputs.ts";
import { resolveProjectViewPort } from "../project/project.ts";
import { keyedDiskFiles } from "./disk_file_keys.ts";
import { copyFromDescriptor } from "../staging/link.ts";
import { checkSourcePath, readProtectedFolders } from "../staging/rules.ts";
import type { OpenTarget } from "../../types/session.ts";

// The `artifact-open` capability: open-time RESOLUTION (reference → path) and MATERIALIZATION
// (echart/svg spec → a self-contained file under the analysis workspace's `presentations/` directory).
// The server resolves a card for the TUI (`POST {A}/artifacts/resolve`), and the REPL printer
// (`dev/chat.ts`) links each entry as an OSC 8 path. The readers that turn a harness display-card part
// into the card model are in `chat_printer.ts`, because the TUI client reads them too.
//
// OPEN-TIME RESOLUTION: a card stores only the semantic reference (analysis-rooted paths, the embedded
// spec, the `pres-` id) — never a resolved location — so the same card resolves to a workspace file
// today and (unchanged) to a local-webserver URL under the planned front+back architecture.

/** Why an artifact is not ready to open. Every case carries what the notice needs to name the path/reason. */
export type OpenArtifactError =
    { type: "unresolved" } | { type: "missing"; path: string } | { type: "materialize_failed"; cause: unknown } | { type: "unavailable"; reason: string };

/**
 * The workspace-reserved directory `echart`/`svg` presentations materialize into, a sibling of the
 * harness-owned `data/`/`runs/`/`reports/` roots. Living inside the analysis tree keeps a
 * presentation next to the artifacts it renders, so a `dataPath` chart can reference its CSV by a
 * relative URL.
 */
const PRESENTATIONS_DIR = "presentations";

/** `{workspaceRoot}/presentations/<filename>`, or `null` when the root is unresolvable (moved/deleted anchor). */
function presentationFilePath(analysisId: string, filename: string): Promise<string | null> {
    return workspaceRootForAnalysisId(analysisId).match(
        (root): string | null => join(root, PRESENTATIONS_DIR, filename),
        () => null,
    );
}

/** An entry of a card that the server writes or that names nothing: each kind but an agent path. */
export type PresentationTarget = Exclude<OpenTarget, { kind: "workspace-file" }>;

/**
 * The path an entry WOULD resolve to, for display beside the card — never materializes and never opens.
 * `echart`/`svg` name their deterministic presentations file (which may not exist until opened); `unavailable`
 * has no path.
 */
export async function resolveEntryPath(analysisId: string, target: PresentationTarget): Promise<string | null> {
    switch (target.kind) {
        case "echart":
            return presentationFilePath(analysisId, `${target.presId}.html`);
        case "svg":
            return presentationFilePath(analysisId, `${target.presId}.svg`);
        case "unavailable":
            return null;
        default: {
            const _exhaustive: never = target;
            return _exhaustive;
        }
    }
}

/**
 * The extensions that a client opens in their default application, compared with no regard to case: their
 * viewers run no formula, and no script except a PDF reader such as Acrobat Reader, which runs the script of a PDF
 * in its own sandbox. A browser runs the script of an `html` or `svg` file, and a spreadsheet the formulas of a
 * `csv` or `xlsx` file, thus each other file is revealed (a decision of the user).
 */
const DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set(["png", "jpg", "jpeg", "gif", "webp", "pdf", "txt", "md"]);

/** How a client shows a ready path: `open` for a document, else `reveal` of the item with its pinned folder. */
export type OpenAction = { action: "open" | "reveal"; folder: string };

/** True for a regular file whose extension is in the document list. */
function isDocument(path: string, isFile: boolean): boolean {
    return isFile && DOCUMENT_EXTENSIONS.has(extname(path).slice(1).toLowerCase());
}

/**
 * The action of a ready path from the facts of its decision: `open` only for a regular file whose extension is in
 * the document list, and `reveal` for each other file and each folder. `folder` is the pinned folder that a reveal of
 * Linux opens.
 */
export function openActionOf(path: string, facts: { isFile: boolean; isFolder: boolean }): OpenAction {
    return { action: isDocument(path, facts.isFile) ? "open" : "reveal", folder: pinnedFolder(path, facts.isFolder) };
}

/**
 * Materialize an entry WITHOUT opening it: `echart`/`svg` write their presentations file and return it;
 * `unavailable` never resolves. The artifact route of the server gives the path to the client that opens it.
 * An `echart` or `svg` file is made on open, thus it is never degraded. Never throws.
 */
export async function materializeTarget(analysisId: string, target: PresentationTarget): Promise<Result<string, OpenArtifactError>> {
    switch (target.kind) {
        case "echart":
            return materializeEchart(analysisId, target);
        case "svg":
            return materializeSvg(analysisId, target);
        case "unavailable":
            return err({ type: "unavailable", reason: target.reason });
        default: {
            const _exhaustive: never = target;
            return _exhaustive;
        }
    }
}

// ── an agent path through ReadAccess (project-view, "A file reference of an agent resolves through ReadAccess") ──

/** What the resolve of an agent path reads and writes beyond SQLite. Tests replace each one. */
export type AgentPathOpts = {
    readonly readAccess: ReadAccess;
    /** The directory of this disk that holds the root of a decided path. */
    readonly directoryOf: (session: AgentSession, root: ReadTarget["root"]) => Promise<string>;
    /** The private copies of the documents of an agent, one folder for each copy. */
    readonly previewsDir: string;
    /** The clock of the removal of the previews. */
    readonly now: () => number;
};

/** The decision of a path and the directory of its root, over one port of the project view. */
function agentReadsOver(resolveProjectView: ResolveProjectView): Pick<AgentPathOpts, "readAccess" | "directoryOf"> {
    const roots = { resolveWorkspaceRoot: resolveWorkspaceRootPort, resolveProjectView, logger: harnessLogger("server") };
    return {
        readAccess: createReadAccess({ files: keyedDiskFiles(roots), resolveProjectView, logger: roots.logger }),
        directoryOf: (session, root) => hostDirectoryOf(roots, session, root),
    };
}

/** The production {@link AgentPathOpts}: one ReadAccess over the ports of the harness, and the previews dir of the channel. */
export const DEFAULT_AGENT_PATH_OPTS: AgentPathOpts = {
    ...agentReadsOver(resolveProjectViewPort),
    previewsDir: env.previewsDir,
    now: Date.now,
};

/**
 * Wrap `opts` with a request-scoped project-view cache so resolving a multi-entry gallery reads SQLite's project view
 * once per distinct `ask` set instead of twice per entry (the decision and the directory of the root). Leaves custom test `readAccess` untouched.
 */
export function scopedAgentPathOpts(opts: AgentPathOpts): AgentPathOpts {
    if (opts.readAccess !== DEFAULT_AGENT_PATH_OPTS.readAccess) return opts;
    const views = new Map<string, Promise<ProjectView>>();
    const cachedView: ResolveProjectView = (session, ask) => {
        const key = `${JSON.stringify(session.scope)}\0${ask?.analysisIds.join("\0") ?? ""}`;
        const hit = views.get(key);
        if (hit !== undefined) return hit;
        const pending = resolveProjectViewPort(session, ask);
        views.set(key, pending);
        return pending;
    };
    return { ...opts, ...agentReadsOver(cachedView) };
}

/** A preview older than this goes at the next start of the server or at the next preview. */
const PREVIEW_TTL_MS = 24 * 60 * 60 * 1000;

/** The most characters of the stem of the name of a preview. */
const PREVIEW_STEM_CHARS = 100;

/** The characters that the stem of the name of a preview keeps. */
const PREVIEW_NAME_CHARS = `${ASCII_UPPERCASE}${ASCII_LOWERCASE}${ASCII_DIGITS}._-`;

/**
 * A decided agent path. `ready` gives the path that a client shows, and with `materialize` how it shows it.
 * `degraded` gives why the path shows broken, and the path for display when ReadAccess decided one.
 */
export type AgentPath =
    { type: "ready"; path: string; open: OpenAction | null } | { type: "degraded"; path: string | null; reason: "out_of_scope" | "not_found" | "unresolved" };

/** The session of the local person on an analysis, with its project now, or `null` when SQLite does not hold the analysis. */
export function readSessionOf(analysisId: string): AgentSession | null {
    const analysis = getAnalysis(analysisId);
    if (analysis.isErr()) {
        getLogger("server").warn({ err: analysis.error, analysisId }, "could not read the analysis of a file reference");
        return null;
    }
    if (analysis.value === null) return null;
    return {
        identity: { user: "local", org: "local" },
        scope: { kind: "analysis", analysisId, projectId: analysis.value.projectId },
        provenance: { agentId: "artifact-resolve", callPath: ["artifact-resolve"] },
        auth: makeLocalAuth(),
    };
}

/**
 * Decide an agent path through ReadAccess. Without `materialize`, it gives the path for display and reads no byte.
 * With it, it opens the path by the confinement rule and decides on that descriptor: a folder and each file that is
 * not a document reveal their real path, a document of a tree that an agent writes opens from a private copy of the
 * descriptor, and a project file opens its original.
 */
export async function resolveAgentPath(
    session: AgentSession,
    path: string,
    materialize: boolean,
    opts: AgentPathOpts = DEFAULT_AGENT_PATH_OPTS,
): Promise<AgentPath> {
    const decided = await opts.readAccess.resolve(session, path);
    if (decided.isErr()) return unresolved(session, path, decided.error);
    const target = decided.value;
    if (target.kind !== "ok") return { type: "degraded", path: null, reason: target.kind === "out_of_scope" ? "out_of_scope" : "not_found" };
    let directory: string;
    try {
        directory = await opts.directoryOf(session, target.root);
    } catch (cause) {
        return unresolved(session, path, cause);
    }
    const display = displayOf(target, directory);
    // The open goes by the confinement rule, thus a link that the lexical decision let pass is out of scope here.
    const opened = await openBelow(directory, target.relative, "any", (file): Promise<AgentPath> => {
        if (materialize) return readyOf(target, file, opts);
        return Promise.resolve(display === null ? { type: "degraded", path: null, reason: "not_found" } : { type: "ready", path: display, open: null });
    });
    if (opened.isErr()) return unresolved(session, path, opened.error);
    switch (opened.value.kind) {
        case "ok":
            return opened.value.value;
        case "out_of_scope":
            return { type: "degraded", path: null, reason: "out_of_scope" };
        case "not_found":
            return { type: "degraded", path: display, reason: "not_found" };
        default: {
            const exhaustive: never = opened.value;
            throw new Error(`unhandled read outcome: ${JSON.stringify(exhaustive)}`);
        }
    }
}

function unresolved(session: AgentSession, path: string, cause: unknown): AgentPath {
    getLogger("server").warn({ err: cause, scope: session.scope, path }, "could not decide a file reference");
    return { type: "degraded", path: null, reason: "unresolved" };
}

/** The path that a person sees for a target: the original of a project file, else the host path of the target. */
function displayOf(target: ReadTarget, directory: string): string | null {
    if (target.root.kind !== "index_root") return join(directory, target.relative);
    const original = originalOf(target.root.indexRootId, target.relative);
    return original === null ? null : join(original.base, original.relative);
}

type Original = { sourcePath: string; base: string; relative: string };

/**
 * The original of a staged path: the stored path of the item whose entry starts the path, the folder that holds the
 * file, and the path below that folder, or `null` when there is none. The entry maps to its item before the open, thus
 * a path `/project/{sourceId}/{entry}/...` opens the file of the person, never a staged entry.
 */
function originalOf(sourceId: string, relative: string): Original | null {
    const item = getItemOfRecordPath(sourceId, relative).unwrapOr(null);
    return item === null ? null : originalIn(item, relative);
}

/** The original of each of `relatives`, some staged paths of one source, by the rule of {@link originalOf}. A path with no original has no key. */
export function originalPathsOf(sourceId: string, relatives: readonly string[]): Result<Map<string, string>, DbError> {
    return listItemsOfRecordPaths(sourceId, relatives).map((items) => {
        const paths = new Map<string, string>();
        for (const [relative, item] of items) {
            const original = originalIn(item, relative);
            if (original !== null) paths.set(relative, join(original.base, original.relative));
        }
        return paths;
    });
}

function originalIn(item: LiveItem, relative: string): Original | null {
    // The walk stages no dot entry, thus a dot segment names no original.
    if (relative.split("/").some((segment) => segment.startsWith("."))) return null;
    if (!item.isDir) return relative === item.entry ? { sourcePath: item.path, base: dirname(item.path), relative: basename(item.path) } : null;
    const below = relative === item.entry ? "" : relative.slice(item.entry.length + 1);
    return { sourcePath: item.path, base: item.path, relative: below };
}

async function readyOf(target: ReadTarget, opened: OpenedBelow, opts: AgentPathOpts): Promise<AgentPath> {
    const facts = { isFile: opened.stats.isFile(), isFolder: opened.stats.isDirectory() };
    if (target.root.kind === "index_root") return projectFileOf(target.root.indexRootId, target.relative);
    if (isDocument(opened.realPath, facts.isFile)) return previewOf(opened, opts);
    return { type: "ready", path: opened.realPath, open: openActionOf(opened.realPath, facts) };
}

/**
 * The original of a project file, opened by the open rule of a pass: the source rules on the stored path of the
 * source now, then the confinement rule below its real path. A source whose path is no longer its real path, or that
 * a rule refuses now, opens nothing, the same as its next pass stages nothing. An original is a file of the person,
 * outside each tree that an agent writes, thus it opens in place. The server never gives a staged path, because an
 * opener can write the path that it gets.
 */
async function projectFileOf(sourceId: string, relative: string): Promise<AgentPath> {
    const original = originalOf(sourceId, relative);
    if (original === null) return { type: "degraded", path: null, reason: "not_found" };
    const checked = await checkSourcePath({ given: original.sourcePath, agentBase: null }, await readProtectedFolders());
    if (checked.isErr() || checked.value.realPath !== original.sourcePath) {
        return { type: "degraded", path: join(original.base, original.relative), reason: "not_found" };
    }
    const opened = await openBelow(original.base, original.relative, "any", ({ realPath, stats }) =>
        Promise.resolve({ realPath, isFile: stats.isFile(), isFolder: stats.isDirectory() }),
    );
    const display = join(original.base, original.relative);
    if (opened.isErr() || opened.value.kind !== "ok") return { type: "degraded", path: display, reason: "not_found" };
    const { realPath, isFile, isFolder } = opened.value.value;
    // The open resolves the folder again, thus another real path is one that the rules did not see.
    if (realPath !== display) return { type: "degraded", path: display, reason: "not_found" };
    return { type: "ready", path: realPath, open: openActionOf(realPath, { isFile, isFolder }) };
}

/**
 * The name of a preview: the stem of the base name with each character outside `A-Z`, `a-z`, `0-9`, `.`, `_`, and `-`
 * replaced by `_` and cut to 100 characters, then `-` and the first 8 characters of the id, then the extension in
 * lowercase. Thus no text of an agent that an opener can read as a command, and no device name of Windows, reaches it.
 */
function previewName(base: string, id: string): string {
    const extension = extname(base);
    const stem = Array.from(base.slice(0, base.length - extension.length), (char) => (PREVIEW_NAME_CHARS.includes(char) ? char : "_"))
        .join("")
        .slice(0, PREVIEW_STEM_CHARS);
    return `${stem}-${id.slice(0, 8)}${extension.toLowerCase()}`;
}

/**
 * A private copy of an agent document: a copy from the descriptor of the decision into a new folder
 * of the previews dir (`0700`), with the mode `0444`. An agent can swap the file for a link after the decision, and
 * the copy keeps the bytes and the type of the decision.
 */
async function previewOf(opened: OpenedBelow, opts: AgentPathOpts): Promise<AgentPath> {
    const slot = await previewSlot(basename(opened.realPath), opts);
    if (slot === null) return { type: "degraded", path: null, reason: "unresolved" };
    const { folder, preview } = slot;
    const staged = await copyFromDescriptor(opened.handle, opened.stats.size, preview);
    if (staged.isErr()) {
        getLogger("server").warn({ err: staged.error.cause, folder }, "could not copy a preview");
        await rm(folder, { recursive: true, force: true });
        return { type: "degraded", path: null, reason: "unresolved" };
    }
    await chmod(preview, 0o444);
    return { type: "ready", path: preview, open: { action: "open", folder } };
}

/** Write bytes that the program made as a private copy, the same as the copy of an agent document. `null` when no copy landed. */
export async function writePreview(
    base: string,
    data: string | Uint8Array,
    opts: Pick<AgentPathOpts, "previewsDir" | "now"> = DEFAULT_AGENT_PATH_OPTS,
): Promise<string | null> {
    const slot = await previewSlot(base, opts);
    if (slot === null) return null;
    const written = await writeFileResultAsync(slot.preview, data, "preview:write");
    if (written.isErr()) {
        getLogger("server").warn({ err: written.error.cause, folder: slot.folder }, "could not write a preview");
        await rm(slot.folder, { recursive: true, force: true });
        return null;
    }
    await chmod(slot.preview, 0o444);
    return slot.preview;
}

/** A new folder of the previews dir, and the path of its one file. `null` when the folder did not land. */
async function previewSlot(base: string, opts: Pick<AgentPathOpts, "previewsDir" | "now">): Promise<{ folder: string; preview: string } | null> {
    void prunePreviews(opts);
    const id = randomUUIDv7();
    const folder = join(opts.previewsDir, id);
    try {
        // The modes are set again, because `mkdir` gives its mode only to a folder that it makes, and a umask can narrow it.
        await mkdir(opts.previewsDir, { recursive: true, mode: 0o700 });
        await chmod(opts.previewsDir, 0o700);
        await mkdir(folder, { mode: 0o700 });
        await chmod(folder, 0o700);
    } catch (cause) {
        getLogger("server").warn({ err: cause, folder }, "could not make the folder of a preview");
        return null;
    }
    return { folder, preview: join(folder, previewName(base, id)) };
}

/**
 * Remove each preview older than 24 hours. The server calls it at its start and at each new preview. A failure goes
 * to the log only, because an old copy harms nothing and the next call tries again.
 */
export async function prunePreviews(opts: Pick<AgentPathOpts, "previewsDir" | "now">): Promise<void> {
    const cutoff = opts.now() - PREVIEW_TTL_MS;
    const names = await readdir(opts.previewsDir).catch((): string[] => []);
    for (const name of names) {
        const path = join(opts.previewsDir, name);
        const facts = await stat(path).catch(() => null);
        if (facts === null || facts.mtimeMs >= cutoff) continue;
        await rm(path, { recursive: true, force: true }).catch((cause: unknown) =>
            getLogger("server").warn({ err: cause, path }, "could not remove an old preview"),
        );
    }
}

/** Write `content` to the presentations file at `dest` (creating its directory), mapping fs faults onto the error channel. */
function writePresentationFile(dest: string, content: string): ResultAsync<string, OpenArtifactError> {
    return mkdirResultAsync(dirname(dest), "materialize:mkdir")
        .andThen(() => writeFileResultAsync(dest, content, "materialize:write"))
        .map(() => dest)
        .mapErr((e): OpenArtifactError => ({ type: "materialize_failed", cause: e.cause }));
}

/** Materialize a `svg` presentation as `presentations/<pres-id>.svg`, reusing the file when it already exists (idempotent). */
async function materializeSvg(analysisId: string, target: Extract<OpenTarget, { kind: "svg" }>): Promise<Result<string, OpenArtifactError>> {
    const dest = await presentationFilePath(analysisId, `${target.presId}.svg`);
    if (dest === null) return err({ type: "unresolved" });
    if (await pathExistsAsync(dest)) return ok(dest);
    return writePresentationFile(dest, target.markup);
}

/**
 * The relative URL a `dataPath` shell fetches its CSV through at render time, derived from where the
 * shell sits (`{root}/presentations/`) against the analysis-rooted `dataPath` — so the shell and the
 * artifact travel together with the analysis tree (copy or move the tree and the chart still finds its
 * data). Segments are percent-encoded so a space/`#` in an artifact name survives URL parsing.
 */
function dataUrlFor(dataPath: string): string {
    const rel = posix.relative(`/${PRESENTATIONS_DIR}`, posix.join("/", dataPath));
    return rel
        .split("/")
        .map((segment) => encodeURIComponent(segment))
        .join("/");
}

/**
 * Materialize an `echart` presentation as `presentations/<pres-id>.html`. The `pres-` id is a genuine
 * content hash of the whole tool input (spec + `dataPath`), and the shell embeds nothing beyond that
 * input — an artifact-sourced chart carries only a RELATIVE URL to its CSV, fetched and parsed inside
 * the shell at render time — so the file is a pure function of the id and is reused when it already
 * exists (idempotent), for both variants. A rewritten CSV needs no rematerialization: the next open
 * fetches the current bytes. A `dataPath` whose SHAPE is invalid (untrusted — it survives a reload from
 * a persisted tool_use, bypassing the live tool's validation) degrades to a shell with a visible
 * no-data note, never a crash.
 */
async function materializeEchart(analysisId: string, target: Extract<OpenTarget, { kind: "echart" }>): Promise<Result<string, OpenArtifactError>> {
    const dest = await presentationFilePath(analysisId, `${target.presId}.html`);
    if (dest === null) return err({ type: "unresolved" });
    if (await pathExistsAsync(dest)) return ok(dest);
    if (target.dataPath === undefined) return writePresentationFile(dest, echartHtml(target.spec, null, null));
    if (validatePath(target.dataPath) !== null) {
        return writePresentationFile(
            dest,
            echartHtml(target.spec, null, `Data file "${target.dataPath}" could not be loaded — the chart is shown without its data.`),
        );
    }
    return writePresentationFile(dest, echartHtml(target.spec, dataUrlFor(target.dataPath), null));
}

// ── the self-contained echart HTML shell ─────────────────────────────────────────────────────────────

/** Minimal HTML-escape for the interior text of our own `<div>` notices (not general-purpose sanitization). */
function escapeHtml(s: string): string {
    return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * Build the self-contained echart HTML: the spec embedded inline, ECharts loaded from an exact-version CDN
 * URL guarded by Subresource Integrity (`echarts@6.1.0`, the version the report templates pin) so a CDN or
 * package compromise cannot swap arbitrary JS into a chart page the user opens, and a VISIBLE fallback
 * notice shown when the script cannot load (offline, or refused by the browser on an integrity mismatch) so
 * a blank tab is never mysterious. `dataUrl`, when present, is the RELATIVE URL of the chart's data
 * artifact, fetched at render time and parsed into `dataset.source` in-page by PapaParse (same
 * exact-version + SRI pinning as ECharts; delimiter auto-detection, `dynamicTyping` for numeric cells,
 * header row first as dimension names) — the data lives only in the artifact, never in this file — with a
 * visible degradation note when the fetch or parse fails (a `file://`-opened page may be denied local data
 * access by the browser). `dataNote`, when present, pre-degrades the shell (an invalid `dataPath` shape
 * refused before a URL was derived). Exported for unit tests. Embedded JSON has `<` escaped so a string
 * field can never break out of the script.
 */
export function echartHtml(spec: Record<string, unknown>, dataUrl: string | null, dataNote: string | null): string {
    // Escape `<` in the embedded JSON so a spec string containing `</script>` cannot terminate the script tag.
    const specJson = JSON.stringify(spec).replaceAll("<", "\\u003c");
    // The URL rides the same escaped-JSON channel as the spec — an untrusted-shaped path cannot break out.
    const dataUrlJson = JSON.stringify(dataUrl).replaceAll("<", "\\u003c");
    const noteAttr = dataNote ? "" : ' style="display:none"';
    // The parser script tag is emitted only for data-carrying shells, so an inline chart stays one fetch.
    const papaScript =
        dataUrl !== null
            ? '<script src="https://cdn.jsdelivr.net/npm/papaparse@5.5.4/papaparse.min.js" integrity="sha384-cLjG6lwXwNDhUhTjXK3ohZ0rY1kC099EjtQic90lF92kT8M0+eD45d1inP5youpY" crossorigin="anonymous"></script>\n'
            : "";
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>inflexa chart</title>
<style>
  html, body { margin: 0; height: 100%; background: #ffffff; font-family: system-ui, -apple-system, sans-serif; }
  #chart { width: 100%; height: 100%; }
  #offline { display: none; padding: 1rem; color: #b5002e; }
  #offline pre { white-space: pre-wrap; word-break: break-word; color: #333333; }
  #datanote { padding: 0.5rem 1rem; color: #804e00; background: #fff8e1; }
</style>
</head>
<body>
<div id="datanote"${noteAttr}>${escapeHtml(dataNote ?? "")}</div>
<div id="chart"></div>
<div id="offline">
  <p>The chart library could not load (are you offline?). The chart spec is shown below.</p>
  <pre id="spec"></pre>
</div>
<script src="https://cdn.jsdelivr.net/npm/echarts@6.1.0/dist/echarts.min.js" integrity="sha384-C2iskrW/uPW46KzOjrvJIQo4YkV8lkD+QS0CrDN18IIPIpT/g2USu8bTP3nvmIAD" crossorigin="anonymous"></script>
${papaScript}<script>
  var spec = ${specJson};
  var dataUrl = ${dataUrlJson};
  function showNote(message) {
    var note = document.getElementById("datanote");
    note.textContent = message;
    note.style.display = "block";
  }
  function render(option) {
    var chart = echarts.init(document.getElementById("chart"));
    chart.setOption(option);
    window.addEventListener("resize", function () { chart.resize(); });
  }
  if (!window.echarts) {
    document.getElementById("chart").style.display = "none";
    document.getElementById("offline").style.display = "block";
    document.getElementById("spec").textContent = JSON.stringify(spec, null, 2);
  } else if (dataUrl === null) {
    render(spec);
  } else {
    fetch(dataUrl)
      .then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.text();
      })
      .then(function (text) {
        if (!window.Papa) throw new Error("the data parser library could not load");
        // Strip a UTF-8 BOM so the first header cell is not prefixed with U+FEFF.
        var body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
        // Array-of-arrays with the header as row 0 IS the ECharts dataset.source shape;
        // dynamicTyping turns numeric cells into numbers so value axes and encode-by-name work.
        var parsed = Papa.parse(body, { dynamicTyping: true, skipEmptyLines: "greedy" });
        if (!parsed.data || parsed.data.length === 0) throw new Error("empty data file");
        spec.dataset = { source: parsed.data };
        render(spec);
      })
      .catch(function (e) {
        showNote('Data file "' + dataUrl + '" could not be loaded (' + e.message + ') — the chart is shown without its data. If this page was opened from disk (file://), the browser may block local data access; serve the analysis folder over HTTP to load it.');
        render(spec);
      });
  }
</script>
</body>
</html>
`;
}

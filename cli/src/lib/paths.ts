import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, posix, resolve, sep, win32 } from "node:path";

/**
 * Contract the user's home-directory prefix to `~` for a compact display path.
 * Only a true path-boundary prefix contracts (exact home, or home followed by the
 * platform separator), so a sibling like `/home/alice-backup` is left untouched
 * rather than mangled into `~-backup`.
 */
export function contractHome(path: string): string {
    const home = homedir();
    if (path === home) return "~";
    // A path-boundary prefix is home followed by the platform separator (`/` on POSIX, `\` on
    // Windows). Both `homedir()` and `canonicalPathAsync` (which backs these display paths via
    // realpath/resolve) yield platform-native separators — they are NOT normalized to `/` —
    // so hard-coding `/` would fail to contract any path on Windows.
    return path.startsWith(`${home}${sep}`) ? `~${path.slice(home.length)}` : path;
}

/**
 * Canonical (symlink-resolved) absolute form of a path. Falls back to resolve() when the
 * path doesn't exist yet (realpath requires existence). Identity must key on the canonical
 * path, or the same physical folder reached via two textual forms — e.g. macOS /var vs
 * /private/var, or any user symlink — would be misread as a move or a copy.
 *
 * The `realpath` runs off the event loop: the local server calls this, and a folder on a hung
 * mount must stop only its own request.
 */
export function canonicalPathAsync(p: string): Promise<string> {
    return realpath(p).catch(() => resolve(p));
}

/**
 * Expand a leading `~` to the home directory, then resolve against `cwd` — the front half of
 * input-path classification, shared with existence pre-checks and removal matching so all three
 * agree on what a raw path resolves to. A client resolves a path of the user with it before it sends
 * the path to the local server, which never sees the folder of the client.
 */
export function expandAndResolve(cwd: string, rawPath: string): string {
    const expanded = rawPath.startsWith("~") ? join(homedir(), rawPath.slice(1)) : rawPath;
    return resolve(cwd, expanded);
}

/**
 * The on-disk marker for a folder: <dir>/.inflexa/id (write-once identity file). The layout lives here, not in
 * the marker module, because a client reads it too, for the check of a folder before a new analysis.
 */
export function markerPath(dir: string): string {
    return join(dir, ".inflexa", "id");
}

/**
 * The nearest folder at or above `path` that no sandbox can replace: in the workspace of an analysis, the step
 * folder `runs/{runId}/{stepId}` at or above it, else the workspace root. Both are inside the read-only mount of
 * the tree, and the one writable mount of a step is the folder `work` below its step folder. Outside a
 * workspace, a folder pins itself and a file pins the folder that holds it. A reveal that opens a folder opens
 * this one, thus a folder that an agent swaps for a link cannot move the reveal to another item.
 */
export function pinnedFolder(path: string, isFolder: boolean): string {
    const form = pathFormOf(path);
    const separator = pathSeparator(form ?? "posix");
    const segments = path.split(separator);
    // The outermost `.inflexa/analyses/<slug>` is the workspace root (`defaultOutputSubdir` of
    // `modules/analysis/output.ts`, which this layer cannot import); an agent can make the same names below it.
    const at = segments.findIndex((segment, i) => segment === ".inflexa" && segments[i + 1] === "analyses" && (segments[i + 2] ?? "") !== "");
    if (at === -1) return isFolder ? path : parentFolder(path, form);
    const rootEnd = at + 3;
    const stepEnd = rootEnd + 3;
    const inStep = segments[rootEnd] === "runs" && (segments[rootEnd + 1] ?? "") !== "" && (segments[rootEnd + 2] ?? "") !== "";
    return segments.slice(0, inStep ? stepEnd : rootEnd).join(separator);
}

/** The folder that holds `path`, in the form of the path. A win32 share root keeps no trailing `\\`. */
function parentFolder(path: string, form: PathForm | null): string {
    if (form !== "win32") return posix.dirname(path);
    const parent = win32.dirname(path);
    return canonicalPath(parent) ?? parent;
}

export function parentPathOf(path: string): string {
    return parentFolder(path, pathFormOf(path));
}

/** The two forms of a stored path (`source_items.path`). The text of the path gives the form, never `process.platform`. */
export type PathForm = "posix" | "win32";

function isSeparator(char: string | undefined): boolean {
    return char === "\\" || char === "/";
}

/** `X:` at the start: a drive letter and its colon. */
function startsWithDrive(path: string): boolean {
    const code = path.charCodeAt(0);
    return path.charAt(1) === ":" && ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a));
}

/** `X:\` or `X:/` at the start. */
function isDrivePath(path: string): boolean {
    return startsWithDrive(path) && isSeparator(path[2]);
}

/** `\\?\` and `\\.\`: a device path, which neither form holds. */
function isDevicePath(path: string): boolean {
    return path.startsWith("\\\\?\\") || path.startsWith("\\\\.\\");
}

/**
 * The form of an absolute path from its text: POSIX when it starts with `/`, win32 when it is a drive path (`X:\` or
 * `X:/`) or a UNC path (`\\server\share`) with no device prefix. `null` when the text is in neither form, for example a
 * relative path, `\x`, and `\\?\C:\x`.
 */
export function pathFormOf(path: string): PathForm | null {
    if (path.startsWith("/")) return "posix";
    if (isDevicePath(path)) return null;
    if (isDrivePath(path)) return "win32";
    if (path.startsWith("\\\\") && !isSeparator(path[2])) {
        // A share needs its server and its share name. `win32.resolve` of `\\srv` alone reads the drive of the current
        // folder on a win32 host, thus the text has no form.
        const [server = "", share = ""] = path.slice(2).replaceAll("/", "\\").split("\\");
        return server !== "" && share !== "" ? "win32" : null;
    }
    return null;
}

/**
 * The canonical text of a path, which reads no disk, or `null` when the path is in neither form (or, with `base`, when
 * `base` is in neither form). Without `base`, `path` is absolute and gives its own form. With `base`, `path` resolves
 * against it in the form of `base`: `path.posix` or `path.win32`.
 *
 * - POSIX: absolute, `/` separators, no trailing `/` except the path `/`, no empty, `.`, or `..` segment.
 * - win32: a drive path `X:\...` with an upper-case drive letter, or a UNC path `\\server\share\...`, with `\` separators,
 *   no `/`, no trailing `\` except the drive root `X:\`, no empty, `.`, or `..` segment, and no device prefix.
 */
export function canonicalPath(path: string, base?: string): string | null {
    const form = pathFormOf(base ?? path);
    if (form === null) return null;
    if (form === "posix") return posix.resolve(...(base === undefined ? [path] : [base, path]));
    // `win32.resolve` of `D:x` reads the current folder of the host, which has no drive `D:` on a POSIX host.
    if (base !== undefined && startsWithDrive(path) && !isSeparator(path[2])) return null;
    const resolved = win32.resolve(...(base === undefined ? [path] : [base, path]));
    if (pathFormOf(resolved) !== "win32") return null;
    const upper = startsWithDrive(resolved) ? `${resolved.charAt(0).toUpperCase()}${resolved.slice(1)}` : resolved;
    // `resolve` keeps the `\` of a share root, which the canonical form of a UNC root does not have.
    return upper.startsWith("\\\\") && upper.endsWith("\\") ? upper.slice(0, -1) : upper;
}

/**
 * Whether an absolute path names a file system of this machine: a drive path on win32, and each absolute path elsewhere.
 * A share of win32 sends the credentials of the person to its server, and a device path names no file. win32 reads
 * `//srv/share` as a share too, thus the path normalizes first. A mapped drive reads as a drive.
 */
export function isOnThisMachine(path: string, platform: NodeJS.Platform = process.platform): boolean {
    return platform === "win32" ? isDrivePath(win32.normalize(path)) : posix.isAbsolute(path);
}

/** The separator of the segments of a form. */
export function pathSeparator(form: PathForm): string {
    return form === "posix" ? "/" : "\\";
}

/**
 * The character after the separator of a form in the binary order. A path under `p` is in `[p, p || bound)`, and the
 * test of the path boundary then reads the separator.
 */
export function pathBound(form: PathForm): string {
    return form === "posix" ? "0" : "]";
}

/** The root of a canonical path: `/`, `X:\`, or `\\server\share`. */
export function pathRoot(path: string): string | null {
    const form = pathFormOf(path);
    if (form === null) return null;
    if (form === "posix") return "/";
    if (isDrivePath(path)) return path.slice(0, 3);
    const [server = "", share] = path.slice(2).split("\\");
    return share === undefined || share === "" ? null : `\\\\${server}\\${share}`;
}

/** Whether a canonical path is a root: `/`, `X:\`, or `\\server\share`. A root has no base name, thus no entry. */
export function isRootPath(path: string): boolean {
    return pathRoot(path) === path;
}

/** The segments of a canonical path below its root, in the order of the path. A root gives none. */
export function pathSegments(path: string): string[] {
    const root = pathRoot(path);
    if (root === null) return [];
    return path
        .slice(root.length)
        .split(pathSeparator(pathFormOf(path) ?? "posix"))
        .filter((segment) => segment !== "");
}

/**
 * The last segment of a path, with the separator of its form. The empty string for a root. A path in neither form (a
 * hand edit) gives its POSIX base name, which is the base name of the text before the form rule.
 */
export function pathBaseName(path: string): string {
    return pathFormOf(path) === null ? posix.basename(path) : (pathSegments(path).at(-1) ?? "");
}

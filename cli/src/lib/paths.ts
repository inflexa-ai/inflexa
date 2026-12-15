import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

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
    const segments = path.split("/");
    // The outermost `.inflexa/analyses/<slug>` is the workspace root (`defaultOutputSubdir` of
    // `modules/analysis/output.ts`, which this layer cannot import); an agent can make the same names below it.
    const at = segments.findIndex((segment, i) => segment === ".inflexa" && segments[i + 1] === "analyses" && (segments[i + 2] ?? "") !== "");
    if (at === -1) return isFolder ? path : dirname(path);
    const rootEnd = at + 3;
    const stepEnd = rootEnd + 3;
    const inStep = segments[rootEnd] === "runs" && (segments[rootEnd + 1] ?? "") !== "" && (segments[rootEnd + 2] ?? "") !== "";
    return segments.slice(0, inStep ? stepEnd : rootEnd).join("/");
}

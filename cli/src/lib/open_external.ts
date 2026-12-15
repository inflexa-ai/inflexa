import { readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { userInfo } from "node:os";
import { posix, win32 } from "node:path";
import { err, errAsync, ok, ResultAsync, type Result } from "neverthrow";

import { browserMode, type BrowserMode } from "./config.ts";
import { terminalEnv } from "./env.ts";
import { errnoCode } from "./fs.ts";

// The two shared helpers of the artifact-open spec: the open of a document or a URL in its default application,
// and the reveal of an item in the file manager, which runs nothing. Each opener of the CLI routes through them,
// thus the selection of the platform, the WSL case included, lives in one place. A failed open never throws and
// never blocks a turn: it gives a `Result`, and each caller degrades to a notice that carries the path.

/**
 * Why an external open could not be spawned. `code` carries the OS error code when known (`ENOENT` for a
 * missing opener binary — a headless box without `xdg-open`) so a caller can distinguish "no opener" from
 * a transient spawn fault, though every caller degrades the same way: a notice with the path.
 */
export type OpenExternalError =
    | { type: "open_failed"; code: string | null; cause: unknown }
    /** No opener ran: no browser or file manager can show on this machine (see {@link noDisplayReason}), or the browser setting is `never`. */
    | { type: "no_display"; reason: NoDisplayReason | "disabled" }
    /** An open helper refused the target, and started nothing. */
    | { type: "refused"; reason: RefusedTarget }
    /** Windows and WSL reveal nothing: Explorer fetches the icon that a file of the folder names, also over SMB. */
    | { type: "no_reveal" };

/**
 * Why an open helper refused a target. The handler of a scheme other than `http:` and `https:` is no browser
 * (`file:`, `ms-msdt:`, `search-ms:`), and a URL of a sign-in or of an MCP server comes from a remote party. A
 * NUL cuts the wide string of Windows, thus another path would open. A folder goes to the reveal, because the
 * opener of macOS launches a package folder.
 */
export type RefusedTarget = "not_path_or_web_url" | "nul" | "folder";

/** Why this session has no display: it runs through SSH, or it is Linux with no X11 and no Wayland display. */
export type NoDisplayReason = "ssh" | "headless";

/** How a person sets the browser setting, for a message. */
const BROWSER_SETTING = '`INFLEXA_BROWSER=never`, or `"browser": "never"` in config.json';

/** The facts of the session that decide if an opener can show a window. Tests give their own. */
export type DisplayFacts = {
    readonly sshConnection: string | null;
    readonly display: boolean;
    readonly platform: NodeJS.Platform;
    readonly wsl: boolean;
};

/**
 * Why an opener cannot show a window in this session, or `null` when it can. Over SSH, `xdg-open` can start and
 * exit 0 with no browser on the screen of the person, thus a success of the spawn proves nothing. WSL opens
 * through Windows, and it needs no Linux display.
 */
export function noDisplayReason(facts: DisplayFacts): NoDisplayReason | null {
    if (facts.sshConnection !== null) return "ssh";
    if (facts.platform === "linux" && !facts.wsl && !facts.display) return "headless";
    return null;
}

/**
 * The `ssh -L` command that forwards `port` of this machine to the same port of the machine of the person. The
 * user and the host come from this session: `SSH_CONNECTION` names the address that the person connected to.
 */
export function sshForwardCommand(port: number, sshConnection: string | null = terminalEnv.sshConnection): string {
    const host = sshConnection?.split(" ")[2] ?? "<this-host>";
    return `ssh -N -L ${port}:127.0.0.1:${port} ${userInfo().username}@${host}`;
}

/**
 * The OS argv that opens `target` (a document, a folder for a reveal, or a URL) in its default application.
 * `platform`/`wsl` are parameters (defaulting to the running host) purely so the selection is
 * unit-testable without mutating the global `process.platform` or the `/proc/version` probe:
 *
 *   - darwin → `open`
 *   - win32  → `cmd /c start "" <target>` (the empty `""` is START's title arg — without it a quoted
 *              path is taken as the window title, not the thing to open)
 *   - WSL    → `explorer.exe`, with a path that {@link openDocument} translates with `wslpath -w` first.
 *              Not `wslview`, which gives its argument to PowerShell.
 *   - linux  → `xdg-open`
 */
// TODO(extend): win32 calls `ShellExecuteW` in place of `cmd /c start`, whose parser runs `&`, `|`, `^`, and `%`
// of a path. Native Windows waits for its own design (artifact-open, the open of each platform).
export function openerArgv(target: string, platform: NodeJS.Platform = process.platform, wsl: boolean = isWsl): string[] {
    if (platform === "darwin") return ["open", target];
    if (platform === "win32") return ["cmd", "/c", "start", "", target];
    if (wsl) return ["explorer.exe", target];
    return ["xdg-open", target];
}

/** True when `/proc/version` names a Microsoft kernel — the standard WSL fingerprint. Pure for testability. */
export function isWslVersion(procVersion: string): boolean {
    return procVersion.toLowerCase().includes("microsoft");
}

// Detected once at module load: WSL identity is fixed for the process lifetime, and the probe reads a
// virtual file that does not exist off-Linux. A read failure (any non-WSL host) is simply "not WSL".
export const isWsl: boolean = (() => {
    if (process.platform !== "linux") return false;
    try {
        return isWslVersion(readFileSync("/proc/version", "utf8"));
    } catch {
        return false;
    }
})();

/**
 * The effectful edges that {@link openUrl}, {@link openDocument}, and {@link revealExternal} drive. A test gives its own, thus the
 * argv selection, the ENOENT degrade, and the WSL translation need no real subprocess. Production gets
 * {@link DEFAULT_OPENER_OPTS}: the detached `Bun.spawn`, the `wslpath -w` translation, and the live facts.
 */
export type OpenerOpts = {
    /** Spawn `cmd` detached with output ignored; MUST throw (as `Bun.spawn` does) when the binary is missing. */
    readonly spawn: (cmd: string[]) => void;
    /** Whether `path` is a folder now; `null` when its `stat` fails. Runs off the event loop. */
    readonly isFolder: (path: string) => Promise<boolean | null>;
    /** Translate a WSL path to its Windows form via `wslpath -w`, or `null` when translation fails. */
    readonly toWindowsPath: (path: string) => string | null;
    /** The running platform (overridable for tests). */
    readonly platform: NodeJS.Platform;
    /** Whether the host is WSL (overridable for tests). */
    readonly wsl: boolean;
    /** `SSH_CONNECTION`, or `null` (overridable for tests). */
    readonly sshConnection: string | null;
    /** Whether an X11 or a Wayland display is set (overridable for tests). */
    readonly display: boolean;
    /** The browser setting, read at each open (overridable for tests). */
    readonly browser: () => BrowserMode;
};

/** Detached spawn: the opener must not keep the CLI's event loop alive (`.unref()`), and its output is discarded. */
function spawnDetached(cmd: string[]): void {
    Bun.spawn({ cmd, stdout: "ignore", stderr: "ignore" }).unref();
}

/** Translate a WSL path to Windows form (`wslpath -w`); `null` on any failure so the fallback can bail cleanly. */
function wslpathWindows(path: string): string | null {
    try {
        const out = Bun.spawnSync(["wslpath", "-w", path]).stdout.toString().trim();
        return out.length > 0 ? out : null;
    } catch {
        return null;
    }
}

/** Whether `path` is a folder, through an async `stat` that a hung mount cannot hold on the thread of the TUI. */
function isFolderNow(path: string): Promise<boolean | null> {
    return stat(path).then(
        (facts) => facts.isDirectory(),
        () => null,
    );
}

/** The live edges of the opener. */
export const DEFAULT_OPENER_OPTS: OpenerOpts = {
    spawn: spawnDetached,
    isFolder: isFolderNow,
    toWindowsPath: wslpathWindows,
    platform: process.platform,
    wsl: isWsl,
    sshConnection: terminalEnv.sshConnection,
    display: terminalEnv.display,
    browser: browserMode,
};

/** The display facts and the browser setting: `null` when a window can show, else the error of the call. */
function displayRefusal(opts: OpenerOpts): OpenExternalError | null {
    if (opts.browser() === "never") return { type: "no_display", reason: "disabled" };
    const noDisplay = noDisplayReason(opts);
    return noDisplay === null ? null : { type: "no_display", reason: noDisplay };
}

/** Spawn the argv of `target` for the platform. Under WSL, a path goes to Windows in its `wslpath -w` form. */
function spawnOpener(target: string, kind: "path" | "url", opts: OpenerOpts): Result<void, OpenExternalError> {
    let platformTarget = target;
    if (opts.wsl && kind === "path") {
        const windowsPath = opts.toWindowsPath(target);
        if (windowsPath === null) return err({ type: "open_failed", code: null, cause: new Error(`wslpath -w gave no path for ${target}`) });
        platformTarget = windowsPath;
    }
    try {
        opts.spawn(openerArgv(platformTarget, opts.platform, opts.wsl));
        return ok(undefined);
    } catch (cause) {
        return err({ type: "open_failed", code: errnoCode(cause) ?? null, cause });
    }
}

/**
 * Open an `http:` or `https:` URL in the default browser, detached. Each other scheme gives `refused`: its
 * handler is no browser (`file:`, `ms-msdt:`, `search-ms:`), and a URL of a sign-in or of an MCP server comes
 * from a remote party. Gives `ok` once the opener started, and `err` (never a throw) when the opener binary is
 * missing or the spawn fails, thus the caller can show the URL. A session with no display gives `no_display`.
 */
export function openUrl(url: string, opts: OpenerOpts = DEFAULT_OPENER_OPTS): Result<void, OpenExternalError> {
    const refusal = displayRefusal(opts);
    if (refusal !== null) return err(refusal);
    if (url.includes("\0")) return err({ type: "refused", reason: "nul" });
    if (!URL.canParse(url) || !["http:", "https:"].includes(new URL(url).protocol)) return err({ type: "refused", reason: "not_path_or_web_url" });
    return spawnOpener(url, "url", opts);
}

/**
 * Open a document, an absolute path that is no folder, in its default application, detached. A folder gives
 * `refused`, because the opener of macOS launches a package folder: a folder goes to {@link revealExternal}. The
 * `stat` runs off the event loop, thus a hung mount holds no thread of the TUI. A session with no display gives
 * `no_display`.
 */
export function openDocument(path: string, opts: OpenerOpts = DEFAULT_OPENER_OPTS): ResultAsync<void, OpenExternalError> {
    const refusal = displayRefusal(opts);
    if (refusal !== null) return errAsync(refusal);
    if (path.includes("\0")) return errAsync({ type: "refused", reason: "nul" });
    if (!(opts.platform === "win32" ? win32 : posix).isAbsolute(path)) return errAsync({ type: "refused", reason: "not_path_or_web_url" });
    return new ResultAsync(
        opts
            .isFolder(path)
            .then((folder): Result<void, OpenExternalError> =>
                folder === true ? err({ type: "refused", reason: "folder" }) : spawnOpener(path, "path", opts),
            ),
    );
}

/**
 * Show `item` in the file manager, and run nothing. macOS selects the item with `open -R`. Linux has no reveal of
 * an item with no new dependency, thus it opens `pinned` (the {@link pinnedFolder} of the item), which no
 * sandbox can replace. Windows and WSL open nothing and give `no_reveal`, because Explorer fetches the icon that
 * a `.url`, `.lnk`, or `.scf` file of the folder names, and the CLI cannot tell each folder that an agent writes.
 */
export function revealExternal(item: string, pinned: string, opts: OpenerOpts = DEFAULT_OPENER_OPTS): Result<void, OpenExternalError> {
    const refusal = displayRefusal(opts);
    if (refusal !== null) return err(refusal);
    if (item.includes("\0") || pinned.includes("\0")) return err({ type: "refused", reason: "nul" });
    if (opts.platform === "win32" || opts.wsl) return err({ type: "no_reveal" });
    try {
        opts.spawn(opts.platform === "darwin" ? ["open", "-R", item] : openerArgv(pinned, opts.platform, false));
        return ok(undefined);
    } catch (cause) {
        return err({ type: "open_failed", code: errnoCode(cause) ?? null, cause });
    }
}

/**
 * One line that tells the person how to open `target` by hand, after an open or a reveal gave `e`. Over SSH, a
 * URL of a loopback port of this machine needs a port-forward first, thus the line gives the `ssh -L` command.
 */
export function openByHandHint(e: OpenExternalError, target: string): string {
    switch (e.type) {
        case "open_failed":
            return `Could not start an opener. Open it by hand: ${target}`;
        case "refused":
            return `The CLI does not open this target (${refusedLine(e.reason)}). Open it by hand: ${target}`;
        case "no_reveal":
            return `On Windows the CLI opens no folder, because Explorer fetches the icons that its files name. Open it by hand: ${target}`;
        case "no_display": {
            if (e.reason === "disabled") return `The browser setting is \`never\` (INFLEXA_BROWSER or \`browser\` in config.json). Open it by hand: ${target}`;
            if (e.reason === "headless") return `This machine has no display, thus no window opens here. Open it by hand: ${target}`;
            const port = loopbackPort(target);
            const forward = port === null ? "" : ` On your computer, forward the port first: ${sshForwardCommand(port)}`;
            return `This session runs through SSH, thus no window opens here. Open it by hand: ${target}${forward}`;
        }
        default: {
            const exhaustive: never = e;
            throw new Error(`unhandled open error: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/**
 * The line that a sign-in prints when no browser opened for its URL. It names the browser setting: a person who
 * signs in over SSH or on a server sets `never`, and the sign-in then tries no browser at all.
 */
export function signInOpenHint(e: OpenExternalError, url: string): string {
    if (e.type === "no_display" && e.reason === "disabled") {
        return `No browser opens, because the browser setting is \`never\` (${BROWSER_SETTING}). Open the URL by hand: ${url}`;
    }
    return `${openByHandHint(e, url)}\nTo skip the browser for each sign-in, set ${BROWSER_SETTING}.`;
}

/** The words for a refused target, in a notice. */
function refusedLine(reason: RefusedTarget): string {
    switch (reason) {
        case "not_path_or_web_url":
            return "only a file or an http or https address opens";
        case "nul":
            return "it holds a NUL character";
        case "folder":
            return "it is a folder";
        default: {
            const exhaustive: never = reason;
            throw new Error(`unhandled refused target: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** The port of an `http` URL of a loopback address, or `null` for each other target. */
function loopbackPort(target: string): number | null {
    if (!URL.canParse(target)) return null;
    const url = new URL(target);
    if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return null;
    return url.port === "" ? 80 : Number(url.port);
}

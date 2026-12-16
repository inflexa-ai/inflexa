import { describe, expect, test } from "bun:test";

import {
    DEFAULT_OPENER_OPTS,
    isWslVersion,
    noDisplayReason,
    openByHandHint,
    openDocument,
    openerArgv,
    openUrl,
    revealExternal,
    signInOpenHint,
    sshForwardCommand,
    type OpenerOpts,
    type ShellExecuteOutcome,
} from "../open_external.ts";
import { executeShell, type WindowsShellDlls } from "../shell_execute_worker.ts";

/** An ENOENT-shaped spawn error, as `Bun.spawn` throws when the opener binary is missing. */
function enoent(): Error {
    return Object.assign(new Error("spawn xdg-open ENOENT"), { code: "ENOENT" });
}

/** The edges of a Linux session with a display, with a spawn that records each argv. Each test overrides a fact. */
function linuxOpts(cmds: string[][], over: Partial<OpenerOpts> = {}): OpenerOpts {
    return {
        spawn: (cmd) => cmds.push(cmd),
        isFolder: () => Promise.resolve(false),
        toWindowsPath: () => null,
        platform: "linux",
        wsl: false,
        sshConnection: null,
        display: true,
        browser: () => "auto",
        shellExecute: () => Promise.resolve({ kind: "unloaded", message: "ShellExecuteW exists only on win32" }),
        ...over,
    };
}

describe("openerArgv", () => {
    test("uses `open` on macOS", () => {
        expect(openerArgv("/d", "darwin", false)).toEqual(["open", "/d"]);
    });

    test("uses `xdg-open` on plain Linux", () => {
        expect(openerArgv("/d", "linux", false)).toEqual(["xdg-open", "/d"]);
    });

    test("uses `explorer.exe` under WSL, never `wslview`, which gives its argument to PowerShell", () => {
        expect(openerArgv("C:\\d", "linux", true)).toEqual(["explorer.exe", "C:\\d"]);
    });
});

describe("Windows opens with no shell", () => {
    /** A Windows session whose `ShellExecuteW` records each target and answers `outcome`. */
    function windowsOpts(cmds: string[][], targets: string[], outcome: ShellExecuteOutcome): OpenerOpts {
        return linuxOpts(cmds, {
            platform: "win32",
            shellExecute: (target) => {
                targets.push(target);
                return Promise.resolve(outcome);
            },
        });
    }

    test("scenario: the file C:\\data\\x&calc&y.pdf reaches ShellExecuteW as it is, and no process starts", async () => {
        const cmds: string[][] = [];
        const targets: string[] = [];
        const path = "C:\\data\\x&calc&y.pdf";

        expect((await openDocument(path, windowsOpts(cmds, targets, { kind: "opened" }))).isOk()).toBe(true);

        expect(targets).toEqual([path]);
        expect(cmds).toEqual([]);
    });

    test("a URL reaches ShellExecuteW as it is, and no process starts", async () => {
        const cmds: string[][] = [];
        const targets: string[] = [];

        expect((await openUrl("https://a.example/?a=1&b=2", windowsOpts(cmds, targets, { kind: "opened" }))).isOk()).toBe(true);

        expect(targets).toEqual(["https://a.example/?a=1&b=2"]);
        expect(cmds).toEqual([]);
    });

    test("a failed load of shell32.dll gives open_failed, and no process starts", async () => {
        const cmds: string[][] = [];
        const opts = windowsOpts(cmds, [], { kind: "unloaded", message: "Failed to open library" });

        expect((await openDocument("C:\\data\\x.pdf", opts))._unsafeUnwrapErr()).toMatchObject({ type: "open_failed", code: null });
        expect((await openUrl("https://a.example", opts))._unsafeUnwrapErr()).toMatchObject({ type: "open_failed", code: null });
        expect(cmds).toEqual([]);
    });

    test("a result of ShellExecuteW of 32 or less gives open_failed with that result", async () => {
        const result = await openDocument("C:\\data\\x.pdf", windowsOpts([], [], { kind: "failed", result: 2 }));
        expect(result._unsafeUnwrapErr()).toMatchObject({ type: "open_failed", code: "2" });
    });

    test("the worker calls CoInitializeEx before ShellExecuteW with UTF-16LE NUL-terminated verb and target", () => {
        const order: string[] = [];
        let seenFlags = 0;
        let seenVerb = "";
        let seenFile = "";
        let seenShow = 0;
        const fakeDlls = (result: number): WindowsShellDlls => ({
            coInitializeEx: (_reserved, flags) => {
                order.push("coInit");
                seenFlags = flags;
                return 0;
            },
            shellExecuteW: (_hwnd, verb, file, _params, _dir, showCmd) => {
                order.push("shellExecuteW");
                seenVerb = verb.toString("utf16le");
                seenFile = file.toString("utf16le");
                seenShow = showCmd;
                return BigInt(result);
            },
        });

        expect(executeShell("C:\\data\\x&calc&y.pdf", () => fakeDlls(42))).toEqual({ kind: "opened" });
        expect(order).toEqual(["coInit", "shellExecuteW"]);
        expect(seenFlags).toBe(0x6);
        expect(seenVerb).toBe("open\0");
        expect(seenFile).toBe("C:\\data\\x&calc&y.pdf\0");
        expect(seenShow).toBe(1);

        expect(executeShell("C:\\data\\x.pdf", () => fakeDlls(32))).toEqual({ kind: "failed", result: 32 });
        expect(
            executeShell("C:\\data\\x.pdf", () => {
                throw new Error("missing shell32.dll");
            }),
        ).toEqual({ kind: "unloaded", message: "Error: missing shell32.dll" });
    });

    test.skipIf(process.platform === "win32")("the worker thread reports unloaded cleanly when shell32.dll is absent", async () => {
        const outcome = await DEFAULT_OPENER_OPTS.shellExecute("C:\\data\\x.pdf");
        expect(outcome.kind).toBe("unloaded");
    });

    test("importing the worker module on the main thread does not install a self.onmessage handler", () => {
        expect(Bun.isMainThread).toBe(true);
        expect(self.onmessage).toBeNull();
    });
});

describe("isWslVersion", () => {
    test("detects a Microsoft kernel string", () => {
        expect(isWslVersion("Linux version 5.15.0-microsoft-standard-WSL2")).toBe(true);
    });
    test("plain Linux is not WSL", () => {
        expect(isWslVersion("Linux version 6.1.0-generic")).toBe(false);
    });
});

describe("openUrl", () => {
    test("spawns the platform argv for an https URL and returns ok", async () => {
        const cmds: string[][] = [];
        expect((await openUrl("https://auth.example/activate?user_code=AB&x=1", linuxOpts(cmds))).isOk()).toBe(true);
        expect(cmds).toEqual([["xdg-open", "https://auth.example/activate?user_code=AB&x=1"]]);
    });

    test("A URL of another scheme is refused: no handler starts", async () => {
        const cmds: string[][] = [];
        for (const url of ["search-ms:query=x&crumb=location:\\\\host\\share", "file:///etc/passwd", "ms-msdt:/id x", "/etc/passwd"]) {
            expect((await openUrl(url, linuxOpts(cmds)))._unsafeUnwrapErr()).toEqual({ type: "refused", reason: "not_path_or_web_url" });
        }
        expect(cmds).toEqual([]);
    });

    test("a URL with a NUL is refused, because a NUL cuts the wide string of Windows", async () => {
        const cmds: string[][] = [];
        expect((await openUrl("https://a.example/\0.exe", linuxOpts(cmds)))._unsafeUnwrapErr()).toEqual({ type: "refused", reason: "nul" });
        expect(cmds).toEqual([]);
    });

    test("degrades to err (never throws) when the opener binary is missing (ENOENT)", async () => {
        const result = await openUrl(
            "https://a.example",
            linuxOpts([], {
                spawn: () => {
                    throw enoent();
                },
            }),
        );
        expect(result._unsafeUnwrapErr()).toMatchObject({ type: "open_failed", code: "ENOENT" });
    });

    test("under WSL a URL goes to explorer.exe as it is", async () => {
        const cmds: string[][] = [];
        expect((await openUrl("https://a.example", linuxOpts(cmds, { wsl: true }))).isOk()).toBe(true);
        expect(cmds).toEqual([["explorer.exe", "https://a.example"]]);
    });
});

describe("openDocument", () => {
    test("opens an absolute path of a file", async () => {
        const cmds: string[][] = [];
        expect((await openDocument("/out/fig.png", linuxOpts(cmds))).isOk()).toBe(true);
        expect(cmds).toEqual([["xdg-open", "/out/fig.png"]]);
    });

    test("refuses a folder, which goes to the reveal, because the opener of macOS launches a package folder", async () => {
        const cmds: string[][] = [];
        const result = await openDocument("/Users/me/Downloads/Tool.app", linuxOpts(cmds, { platform: "darwin", isFolder: () => Promise.resolve(true) }));
        expect(result._unsafeUnwrapErr()).toEqual({ type: "refused", reason: "folder" });
        expect(cmds).toEqual([]);
    });

    test("refuses a relative path and a path with a NUL", async () => {
        const cmds: string[][] = [];
        expect((await openDocument("out/fig.png", linuxOpts(cmds)))._unsafeUnwrapErr()).toEqual({ type: "refused", reason: "not_path_or_web_url" });
        expect((await openDocument("/out/fig.png\0.exe", linuxOpts(cmds)))._unsafeUnwrapErr()).toEqual({ type: "refused", reason: "nul" });
        expect(cmds).toEqual([]);
    });

    test("WSL opens via Windows: explorer.exe with a path that wslpath -w translates, not wslview and not xdg-open", async () => {
        const cmds: string[][] = [];
        const result = await openDocument("/mnt/c/Users/me/x.pdf", linuxOpts(cmds, { wsl: true, toWindowsPath: () => "C:\\Users\\me\\x.pdf" }));
        expect(result.isOk()).toBe(true);
        expect(cmds).toEqual([["explorer.exe", "C:\\Users\\me\\x.pdf"]]);
    });

    test("under WSL a path that wslpath cannot translate gives open_failed, and nothing starts", async () => {
        const cmds: string[][] = [];
        expect((await openDocument("/x.pdf", linuxOpts(cmds, { wsl: true })))._unsafeUnwrapErr()).toMatchObject({ type: "open_failed" });
        expect(cmds).toEqual([]);
    });
});

describe("revealExternal", () => {
    test("The picker reveals a package folder: macOS runs `open -R`, and no program of the folder starts", () => {
        const cmds: string[][] = [];
        const result = revealExternal("/Users/me/Downloads/Tool.app", "/Users/me/Downloads/Tool.app", linuxOpts(cmds, { platform: "darwin" }));
        expect(result.isOk()).toBe(true);
        expect(cmds).toEqual([["open", "-R", "/Users/me/Downloads/Tool.app"]]);
    });

    test("A Linux reveal is not moved by a swapped folder: it opens the pinned folder, not the item", () => {
        const cmds: string[][] = [];
        const item = "/data/t/.inflexa/analyses/qc/runs/r1/s1/work/out/x.command";
        expect(revealExternal(item, "/data/t/.inflexa/analyses/qc/runs/r1/s1", linuxOpts(cmds)).isOk()).toBe(true);
        expect(cmds).toEqual([["xdg-open", "/data/t/.inflexa/analyses/qc/runs/r1/s1"]]);
    });

    test("A Windows reveal opens no Explorer view, also under WSL, and gives no_reveal", () => {
        for (const over of [{ platform: "win32" as const }, { wsl: true }]) {
            const cmds: string[][] = [];
            expect(revealExternal("C:\\w\\x.url", "C:\\w", linuxOpts(cmds, over))._unsafeUnwrapErr()).toEqual({ type: "no_reveal" });
            expect(cmds).toEqual([]);
        }
    });

    test("the hint of no_reveal names the path, for an open by hand", () => {
        expect(openByHandHint({ type: "no_reveal" }, "C:\\w")).toContain("C:\\w");
    });
});

describe("a session with no display", () => {
    test("over SSH, no opener runs, because xdg-open can exit 0 with no browser on the screen of the person", async () => {
        const cmds: string[][] = [];
        const result = await openUrl("http://127.0.0.1:8431/gui/", linuxOpts(cmds, { sshConnection: "10.0.0.5 51000 10.0.0.9 22" }));
        expect(result._unsafeUnwrapErr()).toEqual({ type: "no_display", reason: "ssh" });
        expect(cmds).toEqual([]);
    });

    test("Linux with no X11 and no Wayland display runs no opener and no reveal", async () => {
        const cmds: string[][] = [];
        const opts = linuxOpts(cmds, { display: false });
        expect((await openDocument("/x.pdf", opts))._unsafeUnwrapErr()).toEqual({ type: "no_display", reason: "headless" });
        expect(revealExternal("/x", "/x", opts)._unsafeUnwrapErr()).toEqual({ type: "no_display", reason: "headless" });
        expect(cmds).toEqual([]);
    });

    test("WSL and macOS need no Linux display", () => {
        expect(noDisplayReason({ sshConnection: null, display: false, platform: "linux", wsl: true })).toBeNull();
        expect(noDisplayReason({ sshConnection: null, display: false, platform: "darwin", wsl: false })).toBeNull();
    });

    test("the forward command names the port and the address that the person connected to", () => {
        expect(sshForwardCommand(8431, "10.0.0.5 51000 10.0.0.9 22")).toEndWith("@10.0.0.9");
        expect(sshForwardCommand(8431, "10.0.0.5 51000 10.0.0.9 22")).toStartWith("ssh -N -L 8431:127.0.0.1:8431 ");
    });
});

describe("the browser setting", () => {
    test("`never` runs no opener and no reveal, on each platform, also with a display", async () => {
        for (const platform of ["darwin", "linux", "win32"] as const) {
            const cmds: string[][] = [];
            const opts = linuxOpts(cmds, { platform, browser: () => "never" });
            expect((await openUrl("https://a.example", opts))._unsafeUnwrapErr()).toEqual({ type: "no_display", reason: "disabled" });
            expect((await openDocument("/x.pdf", opts))._unsafeUnwrapErr()).toEqual({ type: "no_display", reason: "disabled" });
            expect(revealExternal("/x", "/x", opts)._unsafeUnwrapErr()).toEqual({ type: "no_display", reason: "disabled" });
            expect(cmds).toEqual([]);
        }
    });

    test("the hint of `never` names the setting and the target", () => {
        const hint = openByHandHint({ type: "no_display", reason: "disabled" }, "/out/fig.png");
        expect(hint).toContain("/out/fig.png");
        expect(hint).toContain("INFLEXA_BROWSER");
        expect(hint).not.toContain("Opened");
    });

    test("a sign-in that opened no browser names the setting, for each reason", () => {
        const url = "https://auth.example/authorize";
        for (const reason of ["ssh", "headless", "disabled"] as const) {
            const hint = signInOpenHint({ type: "no_display", reason }, url);
            expect(hint).toContain("INFLEXA_BROWSER");
            expect(hint).toContain('"browser"');
        }
        expect(signInOpenHint({ type: "open_failed", code: "ENOENT", cause: null }, url)).toContain("INFLEXA_BROWSER");
    });
});

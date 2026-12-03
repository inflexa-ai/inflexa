import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { isPidAlive } from "../../../lib/lock.ts";

const SCRIPT = join(import.meta.dir, "..", "..", "..", "..", "launcher", "macos", "Inflexa Pro.app", "Contents", "MacOS", "inflexa-pro");

// The script runs main only when bash executes it. The driver sources it, puts the fakes in place
// of the dialogs, and points the folders and the installer at the temp tree of the test.
//
// The "stay" window execs sleep, the same shape as the exec of the real dialog: a kill of the job pid
// ends it, and no orphan holds the stdout pipe of the test after the script exits. The "hide" window
// exits at once, as the dialog does when the person pushes Hide.
//
// The bash of macOS is 3.2 and has no BASHPID, thus the window execs sh, which records its own pid:
// the pid of the job.
//
// The kill function records each signal that main sends, so that a test sees a kill to a reaped pid.
const DRIVER = `
source "$SCRIPT"
printf '%s' "$search_dirs" >"$REC/search_dirs.default"
printf '%s' "$installer" >"$REC/installer.default"
kill() { printf '%s\\n' "$*" >>"$REC/kill.log"; builtin kill "$@"; }
show_error() {
  printf '%s' "$window_pid" >"$REC/window.main-pid"
  if builtin kill -0 "$window_pid" 2>/dev/null; then echo alive >"$REC/window.at-dialog"; else echo closed >"$REC/window.at-dialog"; fi
  printf '%s\\0%s\\0' "$1" "$2" >>"$REC/dialog"
}
if [ "$WINDOW" = hide ]; then
  progress_window() { exec /bin/sh -c 'printf "%s" "$$" >"$REC/window.pid"'; }
else
  progress_window() { exec /bin/sh -c 'printf "%s" "$$" >"$REC/window.pid"; exec sleep 30 >/dev/null 2>&1'; }
fi
search_dirs="$A:$B:$C"
installer="$INSTALLER"
main
printf '%s' "$window_pid" >"$REC/window.main-pid"
`;

/** A fake inflexa: it records its path, its argv, its PATH, and if the progress window is alive while it runs. */
function fakeInflexa(output: string, status: number): string {
    return `#!/bin/bash
printf '%s\\n' "$0" >"$REC/inflexa.path"
printf '%s\\n' "$@" >"$REC/inflexa.argv"
printf '%s' "$PATH" >"$REC/inflexa.env-path"
for ((i = 0; i < 500; i++)); do
  [ -s "$REC/window.pid" ] && break
  sleep 0.01
done
if kill -0 "$(cat "$REC/window.pid")" 2>/dev/null; then echo alive >"$REC/window.at-gui"; else echo closed >"$REC/window.at-gui"; fi
printf '%s' ${shellQuote(output)}
exit ${status}
`;
}

function shellQuote(text: string): string {
    return `'${text.replaceAll("'", `'\\''`)}'`;
}

let root: string;
let dirs: { a: string; b: string; c: string; macPath: string; rec: string; stash: string; tmp: string };
let installer: string;

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "inflexa-pro-launcher-"));
    dirs = {
        a: join(root, "local-bin"),
        b: join(root, "homebrew-bin"),
        c: join(root, "usr-local-bin"),
        macPath: join(root, "mac-path"),
        rec: join(root, "records"),
        stash: join(root, "stash"),
        tmp: join(root, "tmp"),
    };
    for (const dir of Object.values(dirs)) mkdirSync(dir);
    installer = join(root, "install.sh");
});

afterEach(() => {
    const pid = recordedPid("window.pid");
    if (pid !== null && isPidAlive(pid)) process.kill(pid, "SIGKILL");
    rmSync(root, { recursive: true, force: true });
});

function write(path: string, text: string): void {
    writeFileSync(path, text, { mode: 0o755 });
}

function run(opts: { window?: "stay" | "hide"; path?: string; tmpdir?: string } = {}): {
    exitCode: number;
    dialogs: [string, string][];
} {
    const result = Bun.spawnSync(["/bin/bash", "-c", DRIVER], {
        env: {
            PATH: opts.path ?? "/usr/bin:/bin",
            HOME: root,
            TMPDIR: opts.tmpdir ?? dirs.tmp,
            SCRIPT,
            REC: dirs.rec,
            STASH: dirs.stash,
            WINDOW: opts.window ?? "stay",
            INSTALLER: installer,
            A: dirs.a,
            B: dirs.b,
            C: dirs.c,
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 15_000,
    });
    const dialogFile = join(dirs.rec, "dialog");
    const parts = existsSync(dialogFile) ? readFileSync(dialogFile, "utf8").split("\0").slice(0, -1) : [];
    const dialogs: [string, string][] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) dialogs.push([parts[i] ?? "", parts[i + 1] ?? ""]);
    return { exitCode: result.exitCode, dialogs };
}

function recorded(name: string): string | null {
    const file = join(dirs.rec, name);
    return existsSync(file) ? readFileSync(file, "utf8") : null;
}

function recordedPid(name: string): number | null {
    const text = recorded(name);
    return text === null || text === "" ? null : Number(text);
}

/** The pid of the window as main holds it, after the script ended: it must be a dead process. */
function expectWindowClosed(): void {
    const pid = recordedPid("window.main-pid");
    expect(pid).not.toBeNull();
    expect(isPidAlive(pid ?? 0)).toBe(false);
}

describe("macos-launcher: the app finds inflexa without the PATH of the shell", () => {
    test("the production search folders are ~/.local/bin, /opt/homebrew/bin, /usr/local/bin, in that order", () => {
        write(join(dirs.a, "inflexa"), fakeInflexa("", 0));

        run();

        expect(recorded("search_dirs.default")).toBe(`${root}/.local/bin:/opt/homebrew/bin:/usr/local/bin`);
    });

    // The release workflow copies install.sh to this path, thus the two must agree.
    test("the production installer is Contents/Resources/install.sh of the app", () => {
        write(join(dirs.a, "inflexa"), fakeInflexa("", 0));

        run();

        expect(resolve(recorded("installer.default") ?? "")).toBe(
            resolve(import.meta.dir, "..", "..", "..", "..", "launcher", "macos", "Inflexa Pro.app", "Contents", "Resources", "install.sh"),
        );
    });

    test("scenario: inflexa is in ~/.local/bin but not in the PATH — the app runs that inflexa gui and no installer", () => {
        write(join(dirs.a, "inflexa"), fakeInflexa("", 0));
        write(installer, `#!/bin/bash\ntouch "$REC/installer.ran"\n`);

        const { exitCode, dialogs } = run();

        expect(exitCode).toBe(0);
        expect(dialogs).toEqual([]);
        expect(recorded("inflexa.path")).toBe(`${join(dirs.a, "inflexa")}\n`);
        expect(recorded("inflexa.argv")).toBe("gui\n");
        expect(recorded("installer.ran")).toBeNull();
    });

    test("scenario: the first folder wins — ~/.local/bin before /opt/homebrew/bin", () => {
        write(join(dirs.a, "inflexa"), fakeInflexa("", 0));
        write(join(dirs.b, "inflexa"), fakeInflexa("", 0));

        const { exitCode } = run();

        expect(exitCode).toBe(0);
        expect(recorded("inflexa.path")).toBe(`${join(dirs.a, "inflexa")}\n`);
    });

    test("the search folders come before the PATH of macOS, and inflexa gui inherits that PATH", () => {
        write(join(dirs.c, "inflexa"), fakeInflexa("", 0));
        write(join(dirs.macPath, "inflexa"), fakeInflexa("", 0));

        const { exitCode } = run({ path: `${dirs.macPath}:/usr/bin:/bin` });

        expect(exitCode).toBe(0);
        expect(recorded("inflexa.path")).toBe(`${join(dirs.c, "inflexa")}\n`);
        expect(recorded("inflexa.env-path")).toBe(`${dirs.a}:${dirs.b}:${dirs.c}:${dirs.macPath}:/usr/bin:/bin`);
    });

    test("an inflexa only in the PATH of macOS runs with no install", () => {
        write(join(dirs.macPath, "inflexa"), fakeInflexa("", 0));
        write(installer, `#!/bin/bash\ntouch "$REC/installer.ran"\n`);

        const { exitCode } = run({ path: `${dirs.macPath}:/usr/bin:/bin` });

        expect(exitCode).toBe(0);
        expect(recorded("inflexa.path")).toBe(`${join(dirs.macPath, "inflexa")}\n`);
        expect(recorded("installer.ran")).toBeNull();
    });
});

describe("macos-launcher: the app shows a progress window until Inflexa Pro opens", () => {
    test("scenario: the window closes when inflexa gui ends — open while gui runs, closed after, exit 0", () => {
        write(join(dirs.a, "inflexa"), fakeInflexa("", 0));

        const { exitCode, dialogs } = run();

        expect(exitCode).toBe(0);
        expect(dialogs).toEqual([]);
        expect(recorded("window.at-gui")).toBe("alive\n");
        expectWindowClosed();
        expect(readdirSync(dirs.tmp)).toEqual([]);
    });

    test("scenario: the window closes before an error dialog", () => {
        write(join(dirs.a, "inflexa"), fakeInflexa("boom", 1));

        const { exitCode, dialogs } = run();

        expect(exitCode).toBe(1);
        expect(dialogs.map(([step]) => step)).toEqual(["Open"]);
        expect(recorded("window.at-gui")).toBe("alive\n");
        expect(recorded("window.at-dialog")).toBe("closed\n");
        expectWindowClosed();
    });

    test("scenario: the person pushes Hide — the install continues, gui runs, exit 0, and no kill goes to the reaped window", () => {
        write(join(dirs.stash, "inflexa"), fakeInflexa("", 0));
        // The installer waits until bash reaped the hidden window: a zombie still answers kill -0.
        write(
            installer,
            `#!/bin/bash
for ((i = 0; i < 500; i++)); do
  [ -s "$REC/window.pid" ] && ! kill -0 "$(cat "$REC/window.pid")" 2>/dev/null && break
  sleep 0.01
done
kill -0 "$(cat "$REC/window.pid")" 2>/dev/null || touch "$REC/installer.saw-window-gone"
cp "$STASH/inflexa" "$A/inflexa"
`,
        );

        const { exitCode, dialogs } = run({ window: "hide" });

        expect(exitCode).toBe(0);
        expect(dialogs).toEqual([]);
        expect(recorded("installer.saw-window-gone")).toBe("");
        expect(recorded("inflexa.path")).toBe(`${join(dirs.a, "inflexa")}\n`);
        expect(recorded("inflexa.argv")).toBe("gui\n");
        expect(recorded("kill.log")).toBeNull();
    });
});

describe("macos-launcher: the app installs a missing inflexa", () => {
    test("scenario: first open on a Mac without inflexa — install, then gui with the inflexa in ~/.local/bin", () => {
        write(join(dirs.stash, "inflexa"), fakeInflexa("", 0));
        write(installer, `#!/bin/bash\ncp "$STASH/inflexa" "$A/inflexa"\necho installed\n`);

        const { exitCode, dialogs } = run();

        expect(exitCode).toBe(0);
        expect(dialogs).toEqual([]);
        expect(recorded("inflexa.path")).toBe(`${join(dirs.a, "inflexa")}\n`);
        expect(recorded("inflexa.argv")).toBe("gui\n");
        expect(recorded("window.at-gui")).toBe("alive\n");
        expectWindowClosed();
        expect(readdirSync(dirs.tmp)).toEqual([]);
    });
});

describe("macos-launcher: a failed step shows its error output", () => {
    test("scenario: the install fails — dialog 'Install' with the output of install.sh, no gui", () => {
        write(join(dirs.stash, "inflexa"), fakeInflexa("", 0));
        write(installer, `#!/bin/bash\ncp "$STASH/inflexa" "$A/inflexa"\necho "curl: (6) Could not resolve host" >&2\nexit 3\n`);

        const { exitCode, dialogs } = run();

        expect(exitCode).toBe(1);
        expect(dialogs).toEqual([["Install", "The install of Inflexa failed:\n\ncurl: (6) Could not resolve host"]]);
        expect(recorded("inflexa.argv")).toBeNull();
        expect(recorded("window.at-dialog")).toBe("closed\n");
        expectWindowClosed();
        expect(readdirSync(dirs.tmp)).toEqual([]);
    });

    test("the install dialog shows the last 20 lines of a longer output", () => {
        write(installer, `#!/bin/bash\nfor ((n = 1; n <= 25; n++)); do echo "line $n"; done\nexit 1\n`);

        const { exitCode, dialogs } = run();

        const last20 = Array.from({ length: 20 }, (_, i) => `line ${i + 6}`).join("\n");
        expect(exitCode).toBe(1);
        expect(dialogs).toEqual([["Install", `The install of Inflexa failed:\n\n${last20}`]]);
    });

    test("scenario: the install succeeds but no inflexa is found — the dialog names the folders", () => {
        write(installer, `#!/bin/bash\necho "installed to /somewhere/else"\n`);

        const { exitCode, dialogs } = run();

        expect(exitCode).toBe(1);
        expect(dialogs).toEqual([["Install", `The install ended, but Inflexa is not in ${dirs.a}:${dirs.b}:${dirs.c}.\n\ninstalled to /somewhere/else`]]);
        expect(recorded("inflexa.argv")).toBeNull();
        expect(recorded("window.at-dialog")).toBe("closed\n");
    });

    test("scenario: inflexa gui fails — dialog 'Open' with the output of inflexa gui", () => {
        write(join(dirs.a, "inflexa"), fakeInflexa("Error: no container runtime (docker or podman)\n", 2));

        const { exitCode, dialogs } = run();

        expect(exitCode).toBe(1);
        expect(dialogs).toEqual([["Open", "Inflexa could not open Inflexa Pro:\n\nError: no container runtime (docker or podman)"]]);
        expect(recorded("inflexa.argv")).toBe("gui\n");
        expect(readdirSync(dirs.tmp)).toEqual([]);
    });

    test("scenario: the output holds bytes that are not UTF-8 — the dialog shows the output without those bytes", () => {
        write(join(dirs.a, "inflexa"), `#!/bin/bash\nprintf 'valid line one\\n\\377\\376valid line two \u2014 end\\n'\nexit 1\n`);

        const { exitCode } = run();

        const dialog = readFileSync(join(dirs.rec, "dialog"));
        expect(exitCode).toBe(1);
        expect(dialog.includes(0xff)).toBe(false);
        expect(dialog.includes(0xfe)).toBe(false);
        expect(dialog).toEqual(Buffer.from("Open\0Inflexa could not open Inflexa Pro:\n\nvalid line one\nvalid line two \u2014 end\0", "utf8"));
    });

    test("scenario: the output is very long — the dialog shows the message of the step and the last 4 KiB of the output", () => {
        write(join(dirs.a, "inflexa"), `#!/bin/bash\nhead -c 2097152 /dev/zero | tr '\\0' x\nprintf '\\nlast line\\n'\nexit 1\n`);

        const { exitCode, dialogs } = run();

        // The last 4096 bytes are 4085 x and "\nlast line\n". $(...) removes the final newline.
        expect(exitCode).toBe(1);
        expect(dialogs).toEqual([["Open", `Inflexa could not open Inflexa Pro:\n\n${"x".repeat(4085)}\nlast line`]]);
    });

    test('scenario: the output holds quotes — output with `"` and `& quit` reaches show_error unchanged as one argument', () => {
        const hostile = `say "boom" & quit\n" & (do shell script "touch /tmp/x") & "\nend run`;
        write(join(dirs.a, "inflexa"), fakeInflexa(hostile, 1));

        const { exitCode, dialogs } = run();

        expect(exitCode).toBe(1);
        expect(dialogs).toEqual([["Open", `Inflexa could not open Inflexa Pro:\n\n${hostile}`]]);
    });

    test("the app cannot make a temporary file — the window closes, then dialog 'Start'", () => {
        write(join(dirs.a, "inflexa"), fakeInflexa("", 0));

        const { exitCode, dialogs } = run({ tmpdir: join(root, "missing") });

        expect(exitCode).toBe(1);
        expect(dialogs).toEqual([["Start", "The app cannot make a temporary file."]]);
        expect(recorded("window.at-dialog")).toBe("closed\n");
        expectWindowClosed();
        expect(recorded("inflexa.argv")).toBeNull();
    });
});

describe("macos-launcher: the app bundle", () => {
    // A checkout writes the git mode of the file to the work tree, thus CI reads the committed bit here.
    test("the launcher script is executable, because macOS cannot start the app without the bit", () => {
        expect(statSync(SCRIPT).mode & 0o111).toBe(0o111);
    });

    test("scenario: the app bundle names an icon that exists — CFBundleIconFile is AppIcon, and Contents/Resources/AppIcon.icns is an icns file", () => {
        const contents = join(SCRIPT, "..", "..");
        const plist = readFileSync(join(contents, "Info.plist"), "utf8");

        expect(plist.match(/<key>CFBundleIconFile<\/key>\s*<string>([^<]*)<\/string>/)?.[1]).toBe("AppIcon");
        expect(readFileSync(join(contents, "Resources", "AppIcon.icns")).subarray(0, 4).toString("latin1")).toBe("icns");
    });
});

import { afterEach, describe, expect, test } from "bun:test";
import { testRender, useTerminalDimensions } from "@opentui/solid";
import { parseColor } from "@opentui/core";

import { renderFrame } from "../../../test_support/tui.ts";
import { DEFAULT_THEME_ID, GLYPHS, size, themes } from "../../../lib/design_system.ts";
import { setTheme } from "../../theme.ts";
import { headerStatusOf, sessionScopeOf } from "../../app.tsx";
import type { BootState } from "../../hooks/boot.ts";
import type { ThreadSnapshot } from "../../hooks/thread.ts";
import { conversationSummary, reportSummary } from "../../../test_support/threads.ts";
import { StatusBar } from "../status_bar.tsx";

// The working-directory path is a wide-terminal-only affordance. StatusBar is dumb — it renders
// whatever path string it is handed — so the width decision lives in the app. These cases pin both:
// the dumb render (path shown iff supplied) and the app-side gate mirrored here over the real terminal
// dimensions, straddling `size.breakpointWide` (120). Booting the whole chat App would drag in a
// runtime, DB, and providers for what is a one-line composition, so the gate is reproduced directly.
function gatedStatusBar(path: string) {
    return () => {
        const dims = useTerminalDimensions();
        return <StatusBar title="inflexa" path={dims().width >= size.breakpointWide ? path : undefined} hints={["ctrl+k"]} />;
    };
}

describe("StatusBar working-directory path", () => {
    test("renders the path segment when one is supplied", async () => {
        const frame = await renderFrame(() => <StatusBar title="inflexa" path="~/work/proj" hints={["ctrl+k"]} />, { width: 130, height: 3 });
        expect(frame).toContain("~/work/proj");
    });

    test("omits the path segment when none is supplied", async () => {
        const frame = await renderFrame(() => <StatusBar title="inflexa" hints={["ctrl+k"]} />, { width: 130, height: 3 });
        expect(frame).not.toContain("~/work/proj");
    });

    test("the app gate shows the path only at/above the breakpoint", async () => {
        const wide = await renderFrame(gatedStatusBar("~/work/proj"), { width: 121, height: 3 });
        expect(wide).toContain("~/work/proj");

        const narrow = await renderFrame(gatedStatusBar("~/work/proj"), { width: 119, height: 3 });
        expect(narrow).not.toContain("~/work/proj");
    });
});

// The scope segment marks a header whose subtitle names the ANALYSIS while the open session is a
// report of it. StatusBar is dumb here too, so these pin both halves: the dumb render (segment shown
// iff supplied) and the app-side gate, reproduced over the REAL derivation `App` passes it through —
// mounting the whole chat App for a one-line composition would drag in a runtime, DB and providers.
describe("StatusBar report scope segment", () => {
    afterEach(() => setTheme(DEFAULT_THEME_ID));

    /** The prop exactly as `App` derives it: the segment rides a report row and nothing else. */
    function scopeFor(snapshot: ThreadSnapshot): string | undefined {
        return sessionScopeOf(snapshot) === "report" ? "report" : undefined;
    }

    test("a report thread shows the segment after the analysis name", async () => {
        const frame = await renderFrame(
            () => <StatusBar title="inflexa" subtitle="rna-seq-2026" scope={scopeFor({ kind: "loaded", thread: reportSummary() })} hints={["ctrl+k"]} />,
            { width: 130, height: 3 },
        );
        const header = frame.split("\n")[0] ?? "";
        expect(header).toContain("report");
        // After the identity pair it qualifies, never before it.
        expect(header.indexOf("report")).toBeGreaterThan(header.indexOf("rna-seq-2026"));
    });

    test("a conversation shows no scope segment", async () => {
        const frame = await renderFrame(
            () => <StatusBar title="inflexa" subtitle="rna-seq-2026" scope={scopeFor({ kind: "loaded", thread: conversationSummary() })} hints={["ctrl+k"]} />,
            { width: 130, height: 3 },
        );
        expect(frame).not.toContain("report");
    });

    test("a snapshot that knows no kind shows no segment either", async () => {
        for (const snapshot of [{ kind: "unresolved" } as const, { kind: "unavailable" } as const, { kind: "absent" } as const]) {
            const frame = await renderFrame(() => <StatusBar title="inflexa" subtitle="rna-seq-2026" scope={scopeFor(snapshot)} hints={["ctrl+k"]} />, {
                width: 130,
                height: 3,
            });
            expect(frame).not.toContain("report");
        }
    });

    // A character frame carries no colour, so it cannot tell an accent segment from one that fell
    // through to opentui's opaque white — which on `github-light`'s pure-white bg is invisible.
    test("the segment paints the accent role, not the white default", async () => {
        setTheme("github-light");
        const setup = await testRender(() => <StatusBar title="inflexa" subtitle="rna-seq-2026" scope="report" hints={["ctrl+k"]} />, {
            width: 130,
            height: 3,
        });
        try {
            await setup.renderOnce();
            let fg: ReturnType<typeof parseColor> | undefined;
            for (const line of setup.captureSpans().lines) {
                for (const span of line.spans) {
                    if (span.text.includes("report")) fg = span.fg;
                }
            }
            expect(fg).toBeDefined();
            expect(fg && parseColor(themes["github-light"].colors.accent).equals(fg)).toBe(true);
        } finally {
            setup.renderer.destroy();
        }
    });
});

// The interrupt hint now lives in the ChatBar footer beside the mode word it depends on (its span-color
// coverage is chat_bar.render.test.tsx). The status bar can no longer even receive it — the prop is gone —
// so this pins the observable contract: a status bar rendered exactly as the chat renders it during a busy
// turn carries no interrupt affordance in its right-hints region.
describe("StatusBar carries no interrupt hint", () => {
    test("renders no interrupt hint while a turn is busy", async () => {
        const frame = await renderFrame(
            () => (
                <StatusBar
                    title="inflexa"
                    subtitle="rna-seq-2026"
                    state={{ text: `${GLYPHS.circleHalf} thinking${GLYPHS.ellipsis}`, tone: "warn" }}
                    hints={["ctrl+k", "ctrl+b", "ctrl+c"]}
                />
            ),
            { width: 130, height: 3 },
        );
        expect(frame).not.toContain("interrupt");
    });
});

// The state segment answers "can I type, and is anything running". `App` derives it through the pure
// `headerStatusOf`, which these cases drive directly: mounting the whole chat App for a precedence of four
// states would drag in a runtime, a server, and providers.
describe("StatusBar state segment", () => {
    const READY: BootState = { phase: "ready", model: "m", connection: { provider: "anthropic", mode: "cliproxy" } };

    test("a model request that the provider retries says so while the turn runs, and the boot wins over it", () => {
        const retry = { attempt: 3, maxRetries: 10, status: 503 };
        expect(headerStatusOf(READY, "busy", 0, retry)).toEqual({
            text: `${GLYPHS.circleHalf} retrying the model request (3/10, HTTP 503)${GLYPHS.ellipsis}`,
            tone: "warn",
        });
        expect(headerStatusOf(READY, "busy", 0, { attempt: 1, maxRetries: 10 }).text).toContain("(1/10, no connection)");
        expect(headerStatusOf(READY, "idle", 0, retry).text).toBe(`${GLYPHS.circle} ready`);
    });

    test("a server that stopped says so, and does not say that the boot failed", async () => {
        const stopped: BootState = { phase: "failed", message: "No Inflexa server answers.", recovery: "start_server" };
        expect(headerStatusOf(stopped, "idle", 0)).toEqual({ text: `${GLYPHS.cross} server not running`, tone: "error" });
        const frame = await renderFrame(
            () => <StatusBar title="inflexa" subtitle="rna-seq-2026" state={headerStatusOf(stopped, "idle", 0)} hints={["ctrl+k"]} />,
            {
                width: 130,
                height: 3,
            },
        );
        expect(frame).toContain("server not running");
    });

    test("a server that stopped answering while the chat was open says that it stopped", () => {
        const crashed: BootState = { phase: "failed", message: "The Inflexa server stopped answering.", recovery: "restart_server" };
        expect(headerStatusOf(crashed, "idle", 0)).toEqual({ text: `${GLYPHS.cross} server stopped`, tone: "error" });
    });

    test("a boot that failed keeps its own words", () => {
        const failed: BootState = { phase: "failed", message: "pid 4821 holds it", recovery: "boot_again" };
        expect(headerStatusOf(failed, "idle", 0)).toEqual({ text: `${GLYPHS.cross} boot failed`, tone: "error" });
    });

    test("the background calls that run show in the header while no turn runs", () => {
        expect(headerStatusOf(READY, "idle", 2)).toEqual({ text: `${GLYPHS.circleHalf} 2 in the background`, tone: "warn" });
    });

    test("a turn wins over the background calls, and a failed turn too", () => {
        expect(headerStatusOf(READY, "busy", 2)).toEqual({ text: `${GLYPHS.circleHalf} thinking${GLYPHS.ellipsis}`, tone: "warn" });
        expect(headerStatusOf(READY, "error", 2)).toEqual({ text: `${GLYPHS.cross} error`, tone: "error" });
    });

    test("a server that needs setup says `setup needed`, also with a failed Postgres job, and never that the boot failed", () => {
        const setup: BootState = { phase: "setup", missing: ["engine", "postgres"], job: null };
        expect(headerStatusOf(setup, "idle", 0)).toEqual({ text: `${GLYPHS.circleHalf} setup needed`, tone: "warn" });
        const failedJob: BootState = {
            phase: "setup",
            missing: ["postgres"],
            job: { state: "failed", startedAt: "t0", failedAt: "t1", failedStep: "containers", message: "exit 1", reason: null, done: [] },
        };
        expect(headerStatusOf(failedJob, "idle", 0)).toEqual({ text: `${GLYPHS.circleHalf} setup needed`, tone: "warn" });
        // The boot wins over a turn and over the background calls.
        expect(headerStatusOf(setup, "busy", 2).text).toBe(`${GLYPHS.circleHalf} setup needed`);
    });

    test("a Postgres job that runs names its step, with the underscore as a space", () => {
        const running = (step: { id: "compose_file" | "images"; startedAt: string } | null): BootState => ({
            phase: "setup",
            missing: ["postgres"],
            job: { state: "running", startedAt: "t0", step, done: [] },
        });
        expect(headerStatusOf(running({ id: "compose_file", startedAt: "t0" }), "idle", 0)).toEqual({
            text: `${GLYPHS.circleHalf} setting up the database: compose file${GLYPHS.ellipsis}`,
            tone: "warn",
        });
        expect(headerStatusOf(running({ id: "images", startedAt: "t0" }), "idle", 0).text).toBe(
            `${GLYPHS.circleHalf} setting up the database: images${GLYPHS.ellipsis}`,
        );
        expect(headerStatusOf(running(null), "idle", 0).text).toBe(`${GLYPHS.circleHalf} setting up the database${GLYPHS.ellipsis}`);
    });

    test("an idle chat on a running server reads ready", () => {
        expect(headerStatusOf(READY, "idle", 0)).toEqual({ text: `${GLYPHS.circle} ready`, tone: "success" });
        expect(headerStatusOf({ phase: "booting" }, "idle", 0)).toEqual({ text: `${GLYPHS.circleHalf} booting${GLYPHS.ellipsis}`, tone: "warn" });
    });
});

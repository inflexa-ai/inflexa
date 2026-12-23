/**
 * The HTML file of a report in a real browser: the policy, the hover, the zoom, the sort, the print, and a reader with no
 * script. The tests drive an installed Chrome over its debug protocol. A machine with no Chrome skips them.
 */

import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";

import { pageBundle } from "../../../scripts/bundle-page.js";
import { readPdfText } from "../../lib/pdf-text.js";
import { parseUnknownRecord } from "../../lib/unknown-containers.js";
import { textOf } from "../../lib/unknown-text.js";
import type { ChartBlock } from "../../contracts/report-blocks.js";
import type { ReportView } from "../../contracts/report-view.js";
import { resolveReportAssetFromInstallation } from "../asset-lookup.js";
import { PAGE_SCRIPT_ASSET } from "../assets.js";
import { buildReportView } from "../build-view.js";
import { DARK_CHART_STYLE, LIGHT_CHART_STYLE } from "../design.js";
import { createReportFiles, type ReportFiles } from "../export-files.js";
import { readFixtureFigure } from "../fixture.js";

/** A browser that starts for the first time on a machine of the CI reads some hundred megabytes from a cold disk. */
const START_LIMIT_MS = 45_000;
setDefaultTimeout(60_000);

const CHROME = ["/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((path) => existsSync(path));

type Message = Record<string, unknown>;

/** The record inside a value that the browser sent, at a path of members. */
function recordAt(value: unknown, ...path: string[]): Message {
    let record = parseUnknownRecord(value) ?? {};
    for (const member of path) record = parseUnknownRecord(record[member]) ?? {};
    return record;
}

/** One tab of a browser of its own. A hidden tab draws no frame, thus two tabs of one browser do not serve. */
class Tab {
    readonly events: Message[] = [];
    private next = 0;
    private readonly waiting = new Map<number, { readonly resolve: (message: Message) => void }>();

    private constructor(
        private readonly socket: WebSocket,
        private readonly browser: Bun.Subprocess,
        private readonly profile: string,
    ) {
        socket.addEventListener("message", ({ data }) => {
            // oxlint-disable-next-line eslint-js/no-restricted-syntax -- each reader takes one record out of the message
            const message = recordAt(JSON.parse(String(data)));
            if (typeof message.id !== "number") this.events.push(message);
            else this.waiting.get(message.id)?.resolve(message);
        });
    }

    static async open(chrome: string, file: string, { script = true, width = 1400 } = {}): Promise<Tab> {
        const profile = mkdtempSync(join(tmpdir(), "report-browser-"));
        const browser = Bun.spawn(
            [chrome, "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--disable-gpu", "about:blank"],
            { stdout: "ignore", stderr: Bun.file(join(profile, "stderr.txt")) },
        );
        try {
            return await Tab.connect(browser, profile, file, { script, width });
        } catch (cause) {
            await stop(browser, profile);
            throw cause;
        }
    }

    private static async connect(browser: Bun.Subprocess, profile: string, file: string, view: { script: boolean; width: number }): Promise<Tab> {
        let port = "";
        // The browser makes the file before it writes the port into it.
        await until(async () => {
            const portFile = Bun.file(join(profile, "DevToolsActivePort"));
            port = (await portFile.exists()) ? ((await portFile.text()).split("\n")[0] ?? "") : "";
            return port !== "";
        }, START_LIMIT_MS).catch(async () => {
            throw new Error(`the browser did not start (exit code ${String(browser.exitCode)}): ${await Bun.file(join(profile, "stderr.txt")).text()}`);
        });
        const targets = z.array(z.object({ type: z.string(), webSocketDebuggerUrl: z.string() }));
        const pages = targets.parse(await (await fetch(`http://127.0.0.1:${port}/json/list`)).json());
        const socket = new WebSocket(pages.find(({ type }) => type === "page")?.webSocketDebuggerUrl ?? "");
        await new Promise((resolve) => socket.addEventListener("open", resolve));
        const tab = new Tab(socket, browser, profile);
        for (const domain of ["Page", "Network", "Log", "Runtime"]) await tab.send(`${domain}.enable`);
        await tab.send("Emulation.setDeviceMetricsOverride", { width: view.width, height: 1000, deviceScaleFactor: 1, mobile: false });
        await tab.send("Emulation.setScriptExecutionDisabled", { value: !view.script });
        await tab.send("Page.navigate", { url: pathToFileURL(file).href });
        await until(() => tab.events.some(({ method }) => method === "Page.loadEventFired"));
        return tab;
    }

    async send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
        const id = (this.next += 1);
        const answer = new Promise<Message>((resolve) => this.waiting.set(id, { resolve }));
        this.socket.send(JSON.stringify({ id, method, params }));
        const { error, result } = await answer;
        if (error !== undefined) throw new Error(`${method}: ${JSON.stringify(error)}`);
        return result;
    }

    /** The value of an expression in the page. The policy of the page does not bind it. */
    async read(expression: string): Promise<unknown> {
        const answer = recordAt(await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }));
        if (answer.exceptionDetails !== undefined) throw new Error(JSON.stringify(answer.exceptionDetails));
        return recordAt(answer, "result").value;
    }

    async move(x: number, y: number, button?: typeof HELD): Promise<void> {
        await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, ...button });
    }

    async drag(from: Place, to: Place): Promise<void> {
        await this.move(from.x, from.y);
        await this.send("Input.dispatchMouseEvent", { type: "mousePressed", ...from, ...HELD });
        await this.move((from.x + to.x) / 2, (from.y + to.y) / 2, HELD);
        await this.move(to.x, to.y, HELD);
        await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...to, button: "left", clickCount: 1 });
    }

    /** The place of a live chart after the scroll to it, and the function that waits until it stands. */
    async chart(id: ChartName): Promise<Place & { width: number; height: number }> {
        await this.read(`${chartOf(id)}.scrollIntoView({ block: "center" })`);
        await until(async () => (await this.read(`${chartOf(id)}.classList.contains("report-chart-drawn")`)) === true);
        const box = await this.read(`(() => { const b = ${chartOf(id)}.querySelector(".report-chart-live").getBoundingClientRect();
            return { x: b.x, y: b.y, width: b.width, height: b.height }; })()`);
        return z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).parse(box);
    }

    /** The tooltip at a place. A chart draws its marks in an animation, thus the pointer moves until it meets one. */
    async hover(id: ChartName, { x, y }: Place): Promise<string> {
        let text = "";
        let shift = 0;
        await until(async () => {
            shift = 1 - shift;
            await this.move(x + shift, y);
            text = textOf(await this.tooltip(id));
            return text !== "";
        });
        return text;
    }

    /** Zoom a chart to the box between two places, as shares of its width and its height. */
    async zoom(id: ChartName, from: Place, to: Place): Promise<void> {
        const box = await this.chart(id);
        const at = ({ x, y }: Place): Place => ({ x: box.x + box.width * x, y: box.y + box.height * y });
        const full = await this.range(id, 0);
        await this.drag(at(from), at(to));
        await until(async () => !Bun.deepEquals(await this.range(id, 0), full));
    }

    /** Push one control of a chart, from the left. */
    async control(id: ChartName, index: 0 | 1 | 2): Promise<void> {
        const box = await this.chart(id);
        const place = { x: box.x + box.width - 76 + 29 * index, y: box.y + 14 };
        await this.drag(place, place);
    }

    /** The genes that the track of the locus draws: each name with the ends of its line. */
    genes(): Promise<unknown> {
        return this.read(`echarts.getInstanceByDom(${chartOf("locus")}.querySelector(".report-chart-live")).getOption().series
            .find((s) => s.xAxisIndex === 1).markLine.data.map(([a, b]) => [a.name, a.coord[0], b.coord[0]])`);
    }

    private tooltip(id: ChartName): Promise<unknown> {
        return this.read(`(() => { const t = [...${chartOf(id)}.querySelector(".report-chart-live").children].find((e) => !e.querySelector("canvas"));
            return t && t.style.visibility !== "hidden" ? t.innerText : ""; })()`);
    }

    /** The range of the x axis at an index, as the chart drew it. */
    range(id: ChartName, axis: number): Promise<unknown> {
        return this.read(
            `echarts.getInstanceByDom(${chartOf(id)}.querySelector(".report-chart-live")).getModel().getComponent("xAxis", ${String(axis)}).axis.scale.getExtent()`,
        );
    }

    async close(): Promise<void> {
        this.socket.close();
        await stop(this.browser, this.profile);
    }
}

type Place = { readonly x: number; readonly y: number };
const HELD = { button: "left", buttons: 1, clickCount: 1 };

/** The place of each chart in the report of `pageView`. */
const CHARTS = { bars: 0, locus: 1, curves: 2 } as const;
type ChartName = keyof typeof CHARTS;

/** The expression that gives the card of one chart in the page. */
function chartOf(name: ChartName): string {
    return `document.querySelectorAll(".report-chart")[${String(CHARTS[name])}]`;
}

async function stop(browser: Bun.Subprocess, profile: string): Promise<void> {
    browser.kill();
    await browser.exited;
    rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}

async function until(done: () => boolean | Promise<boolean>, limitMs = 10_000): Promise<void> {
    for (const end = Date.now() + limitMs; Date.now() < end; await Bun.sleep(25)) if (await done()) return;
    throw new Error("the browser did not reach the state in time");
}

const HOSTILE = '</script><script>window.bad=1</script><img src=x onerror="window.bad=2">';

const binding = (path: string) => ({ kind: "artifact-table", run: "r1", path, hash: "sha256:aa" }) as const;
const chart = (id: ChartName, chartType: ChartBlock["chartType"], encoding: ChartBlock["encoding"], extra: Partial<ChartBlock> = {}): ChartBlock => ({
    kind: "chart",
    id,
    title: id,
    binding: binding(`${id}.csv`),
    chartType,
    encoding,
    ...extra,
});

async function pageView(): Promise<ReportView> {
    const locus = Array.from({ length: 40 }, (_, i) => ({
        pos: 1_000_000 + i * 25_000,
        p: 10 ** -(i % 9),
        r2: i % 5 === 0 ? "" : (i % 10) / 10,
        snp: `rs${String(i)}`,
    }));
    const genes = [{ gene: "FTO", from: 1_100_000, to: 1_500_000 }];
    const arms = [
        { time: 0, surv: 1, arm: "A" },
        { time: 4, surv: 0.5, arm: "A" },
        { time: 8, surv: 0.25, arm: "A" },
        { time: 0, surv: 1, arm: "B" },
        { time: 2, surv: 0.9, arm: "B" },
        { time: 8, surv: 0.8, arm: "B" },
    ];
    const track = { binding: binding("genes.csv"), start: "from", end: "to", label: "gene" };
    const built = await buildReportView({
        document: {
            title: HOSTILE,
            sections: [
                {
                    kind: "section",
                    id: "s1",
                    title: "S",
                    blocks: [
                        chart("bars", "bar", { x: "gene", y: "n" }),
                        chart("locus", "locuszoom", { x: "pos", y: "p", color: "r2", label: "snp" }, { track }),
                        chart("curves", "km", { x: "time", y: "surv", group: "arm" }),
                        { kind: "table", id: "t", title: "T", binding: binding("t.csv") },
                    ],
                },
            ],
        },
        values: {
            bars: { type: "table", rows: [{ gene: HOSTILE, n: 5 }] },
            locus: { type: "table", rows: locus, track: { rows: genes } },
            curves: { type: "table", rows: arms },
            t: { type: "table", rows: [{ p: 0.5 }, { p: 1e-9 }, { p: 0.02 }] },
        },
        readFigure: readFixtureFigure,
    });
    return built._unsafeUnwrap();
}

describe.skipIf(CHROME === undefined)("the HTML file in a browser", () => {
    const chrome = CHROME ?? "";
    const dir = mkdtempSync(join(tmpdir(), "report-page-"));
    const file = join(dir, "report.html");
    let tab: Tab;
    let files: ReportFiles;

    beforeAll(async () => {
        const script = join(dir, PAGE_SCRIPT_ASSET.file);
        writeFileSync(script, await pageBundle());
        files = createReportFiles((name) => (name === PAGE_SCRIPT_ASSET.specifier ? script : resolveReportAssetFromInstallation(name)));
        writeFileSync(file, (await files.html(await pageView()))._unsafeUnwrap());
        tab = await Tab.open(chrome, file);
    });
    afterAll(async () => {
        await tab.close();
        rmSync(dir, { recursive: true });
    });

    it("shows a hostile name as text in a tooltip, and runs no script of it", async () => {
        const box = await tab.chart("bars");
        expect(await tab.hover("bars", { x: box.x + box.width / 2, y: box.y + box.height / 2 })).toContain(HOSTILE);
        expect(await tab.read("typeof window.bad")).toBe("undefined");
    });

    it("names the value of each curve between two steps", async () => {
        const box = await tab.chart("curves");
        const at = z
            .number()
            .parse(await tab.read(`echarts.getInstanceByDom(${chartOf("curves")}.querySelector(".report-chart-live")).convertToPixel({ xAxisIndex: 0 }, 2)`));
        const tooltip = await tab.hover("curves", { x: box.x + at, y: box.y + box.height / 3 });
        expect(tooltip.split("\n").slice(1)).toEqual(["A: 1", "B: 0.9"]);
    });

    it("zooms the plot and its gene track together, and gives the full range back", async () => {
        await tab.chart("locus");
        const full = await tab.range("locus", 0);
        const genes = await tab.genes();
        await tab.control("locus", 0);
        // The zoom control stays on after an undo. The controls are the zoom, the undo, and the restore.
        for (const back of [1, 2] as const) {
            await tab.zoom("locus", { x: 0.4, y: 0.3 }, { x: 0.6, y: 0.5 });
            const [from, to] = z.tuple([z.number(), z.number()]).parse(await tab.range("locus", 0));
            expect(await tab.range("locus", 1)).toEqual([from, to]);
            // The gene reaches past the two ends of the zoom, or past one of them.
            expect(await tab.genes()).toEqual([["FTO", Math.max(from, 1_100_000), Math.min(to, 1_500_000)]]);
            await tab.control("locus", back);
            await until(async () => Bun.deepEquals(await tab.range("locus", 0), full));
            expect(await tab.range("locus", 1)).toEqual(full);
            expect(await tab.genes()).toEqual(genes);
        }
    });

    it("sorts a table with the keyboard, and prints the rows in that order with the picture of a zoomed chart", async () => {
        await tab.read(`document.querySelector("th button").focus()`);
        await tab.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13 });
        await tab.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
        await tab.control("locus", 0);
        await tab.zoom("locus", { x: 0.4, y: 0.3 }, { x: 0.6, y: 0.5 });
        await tab.send("Emulation.setEmulatedMedia", { media: "print" });
        expect(await tab.read(`[...document.querySelectorAll("tbody td")].map((e) => e.textContent)`)).toEqual(["1e-9", "0.02", "0.5"]);
        expect(await tab.read(`[...document.querySelectorAll(".report-chart")].every((card) => card.querySelector("img").offsetWidth > 0)`)).toBe(true);
        expect(await tab.read(`[...document.querySelectorAll(".report-chart-live")].every((live) => live.offsetWidth === 0)`)).toBe(true);
        await tab.send("Emulation.setEmulatedMedia", { media: "" });
        await tab.control("locus", 2);
    });

    it("gives the canvas of a chart back when the window is far from it", async () => {
        await tab.chart("bars");
        await tab.read(`document.body.style.paddingBottom = "9000px"; window.scrollTo(0, 8000)`);
        await until(async () => (await tab.read(`document.querySelectorAll(".report-chart-live, .report-chart-drawn").length`)) === 0);
        await tab.read(`document.body.style.paddingBottom = ""`);
        await tab.chart("bars");
    });

    it("makes no request, breaks no rule of its policy, and refuses an added script", async () => {
        const bars = await tab.chart("bars");
        await tab.hover("bars", { x: bars.x + bars.width / 2, y: bars.y + bars.height / 2 });
        await tab.read(`document.querySelector("th button").click()`);
        const requests = tab.events.filter(({ method }) => method === "Network.requestWillBeSent");
        const urls = requests.map(({ params }) => textOf(recordAt(params, "request").url));
        expect(urls.filter((url) => !url.startsWith("data:"))).toEqual([pathToFileURL(file).href]);
        expect(tab.events.filter(({ method }) => method === "Log.entryAdded" || method === "Runtime.exceptionThrown")).toEqual([]);

        const added = `(async () => {
            const script = document.createElement("script"); script.textContent = "window.bad = 3"; document.body.append(script);
            const text = document.createElement("div"); text.innerHTML = '<img src="data:," onerror="window.bad = 4">'; document.body.append(text);
            const sent = await fetch("https://inflexa.invalid/").then(() => "sent", () => "refused");
            return [typeof window.bad, sent];
        })()`;
        expect(await tab.read(added)).toEqual(["undefined", "refused"]);
        await until(
            () =>
                tab.events.filter(({ method, params }) => method === "Log.entryAdded" && JSON.stringify(params).includes("Content Security Policy")).length >=
                3,
        );
    });

    it("follows the color setting of the reader, keeps each chart, and prints the light look", async () => {
        const setting = (value: "light" | "dark", media = ""): Promise<unknown> =>
            tab.send("Emulation.setEmulatedMedia", { media, features: [{ name: "prefers-color-scheme", value }] });
        const sheet = (): Promise<unknown> => tab.read(`getComputedStyle(document.querySelector(".report-sheet")).backgroundColor`);
        const ink = (): Promise<unknown> =>
            tab.read(`echarts.getInstanceByDom(${chartOf("curves")}.querySelector(".report-chart-live"))?.getOption().legend[0].textStyle.color`);
        await tab.chart("curves");
        await setting("light");
        await until(async () => (await ink()) === LIGHT_CHART_STYLE.quiet);
        expect(await sheet()).toBe("rgb(255, 255, 255)");
        await setting("dark");
        await until(async () => (await ink()) === DARK_CHART_STYLE.quiet);
        expect(await sheet()).toBe("rgb(21, 22, 26)");
        await setting("dark", "print");
        expect(await sheet()).toBe("rgb(255, 255, 255)");
        expect(await tab.read(`${chartOf("curves")}.querySelector("img").offsetWidth > 0`)).toBe(true);
        await setting("light");
        await until(async () => (await ink()) === LIGHT_CHART_STYLE.quiet);
    });

    it("opens the entry of a pressed reference number, and prints each chain", async () => {
        const open = `[...document.querySelectorAll("details")].map((entry) => entry.open)`;
        expect(await tab.read(open)).toEqual([false, false, false, false, false]);
        await tab.read(`document.querySelectorAll(".report-marker a")[1].click()`);
        expect(await tab.read(open)).toEqual([false, true, false, false, false]);
        await tab.send("Emulation.setEmulatedMedia", { media: "print" });
        await until(async () => (await tab.read(`[...document.querySelectorAll(".report-chain")].every((chain) => chain.checkVisibility())`)) === true);
        await tab.send("Emulation.setEmulatedMedia", { media: "" });
    });

    it("prints the header of a long table again on each page", async () => {
        const rows = Array.from({ length: 90 }, (_, index) => ({ measured: index }));
        const document = {
            title: "Long",
            sections: [{ kind: "section" as const, id: "s", title: "S", blocks: [{ kind: "table" as const, id: "t", binding: binding("t.csv") }] }],
        };
        const view = (await buildReportView({ document, values: { t: { type: "table", rows } }, readFigure: readFixtureFigure }))._unsafeUnwrap();
        const long = join(dir, "long.html");
        writeFileSync(long, (await files.html(view))._unsafeUnwrap());
        const page = await Tab.open(chrome, long);
        try {
            const { data } = z.object({ data: z.string() }).parse(await page.send("Page.printToPDF"));
            const text = await readPdfText(Buffer.from(data, "base64"), { first: 2, last: 2 });
            expect(JSON.stringify(text)).toContain("measured");
        } finally {
            await page.close();
        }
    });

    it("shows the pictures to a reader with no script, and hides the controls on a narrow screen", async () => {
        const [still, narrow] = await Promise.all([Tab.open(chrome, file, { script: false }), Tab.open(chrome, file, { width: 480 })]);
        try {
            expect(await still.read(`[...document.querySelectorAll(".report-chart img")].every((e) => e.offsetWidth > 0)`)).toBe(true);
            expect(await still.read(`document.querySelectorAll(".report-chart-live, th button").length`)).toBe(0);
            expect(await narrow.read(`document.documentElement.scrollWidth <= innerWidth`)).toBe(true);
            expect(await still.read(`document.querySelector(".report-sheet").offsetWidth`)).toBe(740);
            await narrow.chart("locus");
            const live = `${chartOf("locus")}.querySelector(".report-chart-live")`;
            expect(await narrow.read(`echarts.getInstanceByDom(${live}).getOption().toolbox[0].show`)).toBe(false);
        } finally {
            await Promise.all([still.close(), narrow.close()]);
        }
    });
});

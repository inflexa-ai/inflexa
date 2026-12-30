import { afterEach, describe, expect, test } from "bun:test";

import { err, type Result } from "neverthrow";

import { configureHostWorkers, hostWorkerSlotsForTest, idleDecodeWorkersForTest, runHostTask } from "../../lib/host-workers.js";
import { FileViewSchema } from "../../contracts/view.js";
import type { ViewFile } from "../../workspace/decode-tasks.js";
import { resolveReportAssetFromInstallation } from "../asset-lookup.js";
import { createDrawSvg, createDrawView, type DrawView } from "../picture.js";
import type { ViewFiles } from "../view-card.js";

const SMALL_SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');

const CHART = { type: "scatter", x: "a", y: "b" } as const;

const table = FileViewSchema.parse({ kind: "table", source: { path: "t.csv" } });
if (table.kind !== "table") throw new Error("the test needs a table");

const VIEW: Parameters<DrawView>[0] = {
    title: undefined,
    view: { ...table, chart: CHART },
    limits: { markupBytes: 1_048_576, cardChars: 1_048_576 },
    budget: { bytes: 1_048_576, cells: 1_000 },
};

const draw = createDrawView(resolveReportAssetFromInstallation);

/** An SVG whose nested layers of `side` x `side` pixels each hold a picture of their own while it draws. */
function layeredSvg(side: number, layers: number): Uint8Array {
    return new TextEncoder().encode(
        `<svg xmlns="http://www.w3.org/2000/svg" width="${String(side)}" height="${String(side)}">${'<g opacity="0.9">'.repeat(layers)}<rect width="100%" height="100%"/>${"</g>".repeat(layers)}</svg>`,
    );
}

/** Whether the process `pid` runs, or ended and its host did not take its exit yet. */
function isAlive(pid: number): boolean {
    try {
        return process.kill(pid, 0);
    } catch {
        return false;
    }
}

/** The kind of the answer of a small decode. */
async function decodeOfTable(): Promise<string> {
    const bytes = new TextEncoder().encode("a\n1\n").buffer;
    const read = await runHostTask({ kind: "table", bytes, path: "t.csv", format: "csv", options: { cellBudget: 10, numericText: true } });
    return read._unsafeUnwrap().kind;
}

/** How a drawing of `svg` ended: `drawn`, or the sentence of its refusal. */
async function endOfDrawing(svg: Uint8Array, widthPx: number): Promise<string> {
    return (await createDrawSvg(resolveReportAssetFromInstallation)(svg, widthPx)).match(
        () => "drawn",
        (refusal) => refusal,
    );
}

/** A drawing that holds its slot in the read of its files, until `release` ends it. */
function heldDrawing(signal?: AbortSignal, drawing = draw, onRead = (): void => undefined) {
    const reading = Promise.withResolvers<undefined>();
    const files = Promise.withResolvers<Result<ViewFiles<ViewFile>, string>>();
    let started = false;
    const drawn = drawing(
        VIEW,
        () => {
            started = true;
            onRead();
            reading.resolve(undefined);
            return files.promise;
        },
        signal,
    ).then((result) => result._unsafeUnwrapErr());
    return { drawn, reading: reading.promise, started: () => started, release: () => files.resolve(err("released")) };
}

afterEach(() => {
    configureHostWorkers({});
});

describe("the slot of a drawing", () => {
    test("a second drawing waits for the first and reads no file, and a decode runs beside them", async () => {
        const first = heldDrawing();
        await first.reading;
        const second = heldDrawing();

        const decoded = await Promise.race([decodeOfTable(), Bun.sleep(10_000).then(() => "the decode waited")]);
        const startedBeside = second.started();
        first.release();
        await second.reading;
        second.release();

        expect(decoded).toBe("rows");
        expect(startedBeside).toBe(false);
        expect([await first.drawn, await second.drawn]).toEqual(["released", "released"]);
    }, 30_000);

    test("a cancel while a drawing waits takes it out of the queue, and the next drawing draws", async () => {
        const first = heldDrawing();
        await first.reading;
        const controller = new AbortController();
        const second = heldDrawing(controller.signal);
        controller.abort();

        expect(await Promise.race([second.drawn, Bun.sleep(5_000)])).toBe("the picture did not draw (aborted)");
        expect(second.started()).toBe(false);
        first.release();
        await first.drawn;
        expect(await endOfDrawing(SMALL_SVG, 10)).toBe("drawn");
    }, 30_000);

    test("a cancel while the files of a drawing load ends it, and the next drawing draws", async () => {
        const controller = new AbortController();
        const first = heldDrawing(controller.signal);
        await first.reading;
        controller.abort();

        const refusal = await Promise.race([first.drawn, Bun.sleep(5_000)]);
        const next = await Promise.race([endOfDrawing(SMALL_SVG, 10), Bun.sleep(5_000)]);
        first.release();

        expect([refusal, next]).toEqual(["the picture did not draw (aborted)", "drawn"]);
    }, 30_000);

    test("a cancel at the start of the read of the files ends a drawing", async () => {
        const controller = new AbortController();
        const drawing = heldDrawing(controller.signal, draw, () => controller.abort());

        const refusal = await Promise.race([drawing.drawn, Bun.sleep(3_000)]);
        drawing.release();

        expect(refusal).toBe("the picture did not draw (aborted)");
    }, 30_000);

    test("files that do not arrive end a drawing, and their read holds its decode slot until it ends", async () => {
        const stalled = heldDrawing(undefined, createDrawView(resolveReportAssetFromInstallation, { filesMs: 50 }));

        const refusal = await Promise.race([stalled.drawn, Bun.sleep(5_000)]);
        const next = await Promise.race([endOfDrawing(SMALL_SVG, 10), Bun.sleep(5_000)]);
        const whileItReads = hostWorkerSlotsForTest().decode.inUse;
        stalled.release();
        await Bun.sleep(0);

        expect([refusal, next]).toEqual(["the files of the view did not arrive in time; nothing was drawn, try again", "drawn"]);
        expect([whileItReads, hostWorkerSlotsForTest().decode.inUse]).toEqual([1, 0]);
    }, 30_000);

    test("a cancel while the idle decode worker of the slot exits ends a drawing before it reads a file", async () => {
        await decodeOfTable();
        const controller = new AbortController();
        const drawing = heldDrawing(controller.signal);
        // The drawing holds its slots now, and the exit of a process takes longer than one turn of the loop.
        await Promise.resolve();
        controller.abort();

        expect(await drawing.drawn).toBe("the picture did not draw (aborted)");
        expect(drawing.started()).toBe(false);
    }, 30_000);

    test("a drawing that needs more than the memory of a decode draws", async () => {
        expect(await endOfDrawing(layeredSvg(5_800, 3), 5_800)).toBe("drawn");
    }, 60_000);

    test("a drawing past its memory fails, and the next drawing draws", async () => {
        expect(await endOfDrawing(layeredSvg(5_800, 8), 5_800)).toBe("the picture did not draw (out of memory)");
        expect(await endOfDrawing(SMALL_SVG, 10)).toBe("drawn");
    }, 60_000);

    test("the idle decode worker of the slot exits before a drawing starts, and no decode runs in the worker of a drawing", async () => {
        configureHostWorkers({ memoryMib: 1392 });
        await decodeOfTable();
        const [idle = -1] = idleDecodeWorkersForTest();
        expect(isAlive(idle)).toBe(true);

        const first = heldDrawing();
        await first.reading;
        expect(isAlive(idle)).toBe(false);
        first.release();
        await first.drawn;

        expect(await endOfDrawing(SMALL_SVG, 10)).toBe("drawn");
        expect(idleDecodeWorkersForTest()).toEqual([]);
    });
});

/**
 * The place of the names that a dense figure draws with a leader line: clear of each other name, of each leader
 * line, and of each point, inside the plot.
 */

import { describe, expect, it } from "bun:test";

import { CHART_PAGE_TEXT_PX } from "../../design.js";
import { guideBoxes } from "../dense.js";
import { leaderNameBox, nameAnchors, overlaps, PAGE_PLOT_FRAME, placeLeaderNames, type NameFrame, type PlotRange } from "../label-room.js";

type Place = { readonly x: number; readonly y: number };

/** A plot of 100 by 100 data units drawn at 200 by 100 pixels with text of 10 pixels. One pixel is half a unit on x. */
const PLOT: PlotRange = { x: { min: 0, max: 100 }, y: { min: 0, max: 100 } };
const FRAME: NameFrame = { widthPx: 200, heightPx: 100, textPx: 10 };

describe("placeLeaderNames", () => {
    it("places a name at its first side where nothing covers it", () => {
        const [placed] = placeLeaderNames([{ x: 20, y: 50, text: "Kal1" }], { xs: [20], ys: [50], pointPx: 4 }, PLOT, ["right", "left"], 100, FRAME);
        // The anchor sits one point radius and one gap right of the point: 2 + 4 pixels, which is 3 units.
        expect(placed).toEqual({ x: 23, y: 50, side: "right" });
    });

    it("moves a name off a cluster of points to the next free side", () => {
        const cluster = Array.from({ length: 40 }, (_value, index) => 22 + index / 2);
        const xs = [20, ...cluster];
        const ys = [50, ...cluster.map(() => 50)];
        const [placed] = placeLeaderNames([{ x: 20, y: 50, text: "Kal1" }], { xs, ys, pointPx: 4 }, PLOT, ["right", "left"], 100, FRAME);
        expect(placed).toEqual({ x: 17, y: 50, side: "left" });
    });

    it("keeps two names of neighbor points apart, and keeps the second leader line off the first name", () => {
        const names = [
            { x: 50, y: 50, text: "sesB" },
            { x: 52, y: 51, text: "Hml" },
        ];
        const placed = placeLeaderNames(names, { xs: [50, 52], ys: [50, 51], pointPx: 4 }, PLOT, ["right", "left"], 100, FRAME);
        const [first, second] = placed.map((name, index) => {
            if (name === undefined) throw new Error("the placed name is absent");
            return leaderNameBox(name, names[index]?.text ?? "", PLOT, FRAME);
        });
        if (first === undefined || second === undefined) throw new Error("the two names hold no box");
        expect(overlaps(first, second)).toBe(false);
    });

    it("moves a name over a point near the edge of the plot inside the plot", () => {
        const [placed] = placeLeaderNames([{ x: 1, y: 10, text: "rs657452" }], { xs: [1], ys: [10], pointPx: 4 }, PLOT, ["top"], 100, FRAME);
        // The name is 8 characters of 6.2 pixels, thus its center sits 24.8 pixels, or 12.4 units, from the left edge.
        expect(placed?.side).toBe("top");
        expect(placed?.x).toBe(12.4);
    });

    describe("seven points close together at the right edge", () => {
        const plot: PlotRange = { x: { min: -2.5, max: 2.5 }, y: { min: 0, max: 4 } };
        // In the order of their weight, as a volcano names them.
        const names = [
            { x: 2.255, y: 3.076, text: "SMG108" },
            { x: 2.265, y: 2.946, text: "SMG103" },
            { x: 1.93, y: 2.882, text: "SMG107" },
            { x: 2.229, y: 2.774, text: "SMG102" },
            { x: 2.325, y: 2.119, text: "SMG101" },
            { x: 2.277, y: 2.119, text: "SMG109" },
            { x: 1.951, y: 1.438, text: "SMG105" },
        ];
        const cutoff = guideBoxes([{ markLine: { data: [{ xAxis: -1 }, { xAxis: 1 }, { yAxis: 1.301 }] } }], plot, PAGE_PLOT_FRAME);
        const points = { xs: names.map(({ x }) => x), ys: names.map(({ y }) => y), pointPx: 5 };
        const placed = placeLeaderNames(names, points, plot, ["right", "left", "top"], 4, PAGE_PLOT_FRAME, cutoff);
        const lines = names.flatMap((name, index) => {
            const at = placed[index];
            return at === undefined ? [] : [{ from: name, to: at }];
        });

        it("keeps each name near its point", () => {
            const lineHeight = (1.3 * PAGE_PLOT_FRAME.textPx * 4) / PAGE_PLOT_FRAME.heightPx;

            expect(lines.filter(({ from, to }) => Math.abs(to.y - from.y) > 5 * lineHeight)).toEqual([]);
            expect(lines.length).toBeGreaterThanOrEqual(6);
        });

        it("crosses no two leader lines", () => {
            const turn = (a: Place, b: Place, c: Place): number => Math.sign((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x));
            const cross = lines.flatMap((one, index) =>
                lines
                    .slice(index + 1)
                    .filter(
                        (other) =>
                            turn(one.from, one.to, other.from) * turn(one.from, one.to, other.to) < 0 &&
                            turn(other.from, other.to, one.from) * turn(other.from, other.to, one.to) < 0,
                    )
                    .map((other) => `${one.from.text} x ${other.from.text}`),
            );

            expect(cross).toEqual([]);
        });
    });

    it("names each of four points that lie on each other in a corner", () => {
        const plot: PlotRange = { x: { min: -4, max: 4 }, y: { min: 0, max: 12 } };
        const names = ["GENE26", "GENE575", "GENE1406", "GENE1955"].map((text) => ({ x: -4, y: 12, text }));
        const placed = placeLeaderNames(names, { xs: [-4], ys: [12], pointPx: 5 }, plot, ["right", "left", "top"], 12, PAGE_PLOT_FRAME);
        const lineHeight = (1.3 * PAGE_PLOT_FRAME.textPx * 12) / PAGE_PLOT_FRAME.heightPx;

        expect(placed.map((name) => name && Math.round((12 - name.y) / lineHeight))).toEqual([1, 2, 3, 4]);
    });

    it("takes the place that covers the fewest points where no place is free", () => {
        const xs: number[] = [];
        const ys: number[] = [];
        for (let x = 0; x <= 100; x += 1) {
            for (let y = 0; y <= 100; y += 2) {
                xs.push(x);
                ys.push(y);
            }
        }
        const placed = placeLeaderNames([{ x: 50, y: 50, text: "gas" }], { xs, ys, pointPx: 2 }, PLOT, ["right"], 100, FRAME);
        expect(placed[0]?.side).toBe("right");
        expect(placeLeaderNames([{ x: 50, y: 50, text: "gas" }], { xs, ys, pointPx: 2 }, PLOT, ["right"], 100, FRAME)).toEqual(placed);
    });
});

describe("nameAnchors", () => {
    /** The height of one name on the square plot: 1.3 lines of the page text, at 240 pixels for the 100 units. */
    const LINE = (1.3 * CHART_PAGE_TEXT_PX * 100) / 240;

    /** The names at one median, with their anchors, where each one found a place. */
    function crowded(count: number): number[] {
        const names = Array.from({ length: count }, (_name, index) => ({ x: 50, y: 50, text: `cluster ${index}` }));
        return nameAnchors(
            names,
            names.map(() => 1),
            PLOT,
        ).flatMap((anchor) => (anchor === undefined ? [] : [anchor.y]));
    }

    /** True when no two names of one x cover each other, and each name that moved stays inside the plot. */
    function clear(ys: readonly number[]): boolean {
        const sorted = [...ys].sort((a, b) => a - b);
        const apart = sorted.every((y, place) => place === 0 || y - (sorted[place - 1] ?? Number.NaN) >= LINE - 1e-9);
        return apart && ys.every((y) => y === 50 || (y - LINE / 2 >= 0 && y + LINE / 2 <= 100));
    }

    it("moves each name of one crowded median to its own line, thus the eighth name covers no other", () => {
        const ys = crowded(8);
        expect(ys.length).toBe(8);
        expect(clear(ys)).toBe(true);
    });

    it("draws no name where no line inside the plot is free", () => {
        const ys = crowded(40);
        expect(ys.length).toBeLessThan(40);
        expect(clear(ys)).toBe(true);
    });
});

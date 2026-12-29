import { describe, expect, test } from "bun:test";

import { CHANNEL_COLORS, channelLooks } from "../channel-colors.js";

const [BLUE, GREEN, RED, MAGENTA, YELLOW] = CHANNEL_COLORS;
const colorsOf = (...names: string[]): string[] => channelLooks(names).map(({ color }) => color);

describe("channelLooks", () => {
    test("a marker has its color in each file, and the nuclei are blue under it", () => {
        expect(colorsOf("DAPI", "PanCK", "CD8")).toEqual([BLUE, RED, GREEN]);
        expect(colorsOf("CD8a", "Hoechst 33342", "Ki-67", "CD20")).toEqual([GREEN, BLUE, MAGENTA, YELLOW]);
        expect(channelLooks(["DAPI", "PanCK"]).map(({ ground }) => ground)).toEqual([true, false]);
    });

    test("two markers with one color, and a repeated name, get two colors", () => {
        const colors = colorsOf("CD3", "CD3e", "PanCK", "PanCK (2)", "DAPI", "DAPI (2)");
        expect(new Set(colors).size).toBe(colors.length);
        expect(channelLooks(["DAPI", "DAPI (2)"]).map(({ ground }) => ground)).toEqual([true, true]);
    });

    test("the channels of a color picture are its red, its green, and its blue, and the transparency does not show", () => {
        expect(channelLooks(["Red", "Green", "Blue", "Alpha"])).toMatchObject([
            { color: "#ff0000", ground: false, shown: true },
            { color: "#00ff00", ground: false, shown: true },
            { color: "#0000ff", ground: false, shown: true },
            { shown: false },
        ]);
    });

    test("only the first eight channels show", () => {
        const looks = channelLooks(Array.from({ length: 40 }, (_, at) => `Marker ${String(at)}`));
        expect(looks.map(({ shown }) => shown).lastIndexOf(true)).toBe(7);
        expect(new Set(looks.slice(0, 7).map(({ color }) => color)).size).toBe(7);
    });
});

import { describe, expect, it } from "bun:test";
import { isHexColor } from "../../lib/test/text-shapes.js";

import {
    CHART_BODY_PX,
    CHART_EXPORT_SIZES,
    CHART_INK,
    CHART_PAGE_TEXT_PX,
    CHART_PALETTE,
    CHART_PRINT_TEXT_PX,
    CHART_THEMES,
    CHART_WIDE_PALETTE,
    chartTheme,
    DARK_CHART_STYLE,
    DIVERGING_RAMP,
    exportSizeFor,
    JOURNAL_CHART_STYLE,
    LIGHT_CHART_STYLE,
    MUTED_CHART_COLOR,
    SEQUENTIAL_RAMP,
    styledColor,
} from "../design.js";
import { EMBEDDING_GROUND } from "../figures/embedding.js";
import { LD_BINS, LEAD_VARIANT_COLOR, RECOMBINATION_COLOR } from "../figures/locuszoom.js";
import { CELL_GROUND_COLOR } from "../figures/oncoprint.js";
import { optionOf } from "./options.js";

/** The axis types of the chart runtime. A theme styles an axis by its type, and never by `xAxis` or `yAxis`. */
const AXIS_TYPES = ["categoryAxis", "valueAxis", "logAxis", "timeAxis"] as const;

function asObj(value: unknown): Record<string, unknown> {
    return optionOf(value);
}

describe("the theme of a chart", () => {
    const light = chartTheme(CHART_PAGE_TEXT_PX, LIGHT_CHART_STYLE);

    it("shows the left and the bottom axis lines, with outside ticks and no split line", () => {
        for (const type of AXIS_TYPES) {
            const axis = asObj(light[type]);
            expect(asObj(axis.axisLine).show).toBe(true);
            // A value axis frames the plot at its edge, and a category axis stands on the zero of the value axis.
            expect(asObj(axis.axisLine).onZero).toBe(type === "categoryAxis" ? undefined : false);
            expect(asObj(axis.axisTick)).toMatchObject({ show: true, inside: false });
            expect(asObj(axis.splitLine).show).toBe(false);
            // A figure with lanes shows the lines, and the runtime draws light ones where the theme names no color.
            expect(asObj(asObj(axis.splitLine).lineStyle).color).toBe(asObj(asObj(light.radar.splitLine).lineStyle).color);
        }
        // The chart runtime reads the axis style of a theme by the axis type alone, thus no member names an axis by place.
        expect("xAxis" in light).toBe(false);
    });

    it("frames no legend, and names no toolbox", () => {
        expect(asObj(light.legend)).toMatchObject({ borderWidth: 0, bottom: 0 });
        expect("toolbox" in light).toBe(false);
    });

    it("has the journal look for a figure file, and the font of the page on the page", () => {
        const styleOf = (name: string): unknown => CHART_THEMES.find((theme) => theme.name === name)?.style;
        expect(Object.values(CHART_EXPORT_SIZES).map(({ theme }) => styleOf(theme))).toEqual(Array(3).fill(JOURNAL_CHART_STYLE));
        expect(chartTheme(CHART_PRINT_TEXT_PX, JOURNAL_CHART_STYLE).textStyle).toEqual({
            fontFamily: "Helvetica, Arial, sans-serif",
            fontSize: CHART_PRINT_TEXT_PX,
            color: CHART_INK,
        });
        expect(light.textStyle.fontFamily).toBe("Inter, Helvetica, Arial, sans-serif");
    });
});

/** The relative luminance of WCAG 2, and the contrast of two colors. */
function luminance(color: string): number {
    const [r = 0, g = 0, b = 0] = [1, 3, 5].map((at) => {
        const channel = Number.parseInt(color.slice(at, at + 2), 16) / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string): number {
    const [low = 0, high = 0] = [luminance(a), luminance(b)].sort((one, other) => one - other);
    return (high + 0.05) / (low + 0.05);
}

describe("the colors of the dark style read", () => {
    it("keeps a color text that is the name of a member of each object", () => {
        for (const text of ["constructor", "toString", "__proto__"]) expect(styledColor(text, DARK_CHART_STYLE)).toBe(text);
    });

    const dark = (color: string): string => styledColor(color, DARK_CHART_STYLE);
    const { ground } = DARK_CHART_STYLE;

    it("gives each series color, each r² color, and each text a contrast of 3:1 or more on the sheet", () => {
        const series = [...CHART_WIDE_PALETTE, ...LD_BINS.map(({ color }) => color), LEAD_VARIANT_COLOR, RECOMBINATION_COLOR].map(dark);
        const faint = [...series, DARK_CHART_STYLE.ink, DARK_CHART_STYLE.quiet].filter((color) => contrast(color, ground) < 3);
        expect(faint).toEqual([]);
        expect(new Set(CHART_WIDE_PALETTE.map(dark)).size).toBe(CHART_WIDE_PALETTE.length);
    });

    it("keeps the low end of the sequential ramp visible, and its lightness grows with the value", () => {
        const ramp = SEQUENTIAL_RAMP.map(dark);
        expect(contrast(ramp[0] ?? "", ground)).toBeGreaterThan(2.5);
        const light = ramp.map(luminance);
        expect(light).toEqual([...light].sort((a, b) => a - b));
    });

    it("makes the null category, the empty cell, and the middle of the diverging ramp recede", () => {
        for (const color of [MUTED_CHART_COLOR, CELL_GROUND_COLOR, EMBEDDING_GROUND, DIVERGING_RAMP[1]]) expect(contrast(dark(color), ground)).toBeLessThan(3);
    });
});

describe("the figure rules of the design source", () => {
    it("sets the export text at 7 points at the column width, at 96 pixels for each inch", () => {
        expect(CHART_PRINT_TEXT_PX).toBeCloseTo((7 * 96) / 72, 2);
    });

    it("holds 24 distinct hues past eight categories, and opens with the Okabe-Ito set in its order", () => {
        expect([...CHART_PALETTE]).toEqual(["#0072b2", "#d55e00", "#009e73", "#e69f00", "#cc79a7", "#56b4e9", "#f0e442", "#000000"]);
        expect(CHART_WIDE_PALETTE).toHaveLength(24);
        expect(new Set(CHART_WIDE_PALETTE).size).toBe(24);
        expect(CHART_WIDE_PALETTE.slice(0, 8)).toEqual([...CHART_PALETTE]);
        for (const color of CHART_WIDE_PALETTE) expect(isHexColor(color)).toBe(true);
    });
});

describe("the export size of a tall chart body", () => {
    it("keeps each size for the default body", () => {
        expect(exportSizeFor(CHART_EXPORT_SIZES.single, CHART_BODY_PX)).toBe(CHART_EXPORT_SIZES.single);
    });

    it("keeps the column width, and grows the height in the ratio of the body", () => {
        const grown = exportSizeFor(CHART_EXPORT_SIZES.single, 1.5 * CHART_BODY_PX);
        expect([grown.widthPx, grown.widthMm, grown.heightPx, grown.heightMm]).toEqual([336, 89, 380, 101]);
    });

    it("stops the height at 170 mm, the journal maximum, and keeps the slide box", () => {
        const grown = exportSizeFor(CHART_EXPORT_SIZES.double, 4 * CHART_BODY_PX);
        expect([grown.widthPx, grown.heightPx, grown.heightMm]).toEqual([692, 642, 170]);
        expect(exportSizeFor(CHART_EXPORT_SIZES.slide, 4 * CHART_BODY_PX)).toBe(CHART_EXPORT_SIZES.slide);
    });
});

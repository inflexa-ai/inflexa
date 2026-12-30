/** The sizes, the palettes, and the themes of the charts of a report. The module imports no Node module, thus a browser loads it. */

/** The height of the chart body on the page, in pixels, for a chart that states no height of its own. */
export const CHART_BODY_PX = 400;

/** The registered names of the two ECharts themes of the page. */
export const ECHARTS_THEME_NAME = "inflexa";
export const ECHARTS_DARK_THEME_NAME = `${ECHARTS_THEME_NAME}-dark`;

/**
 * The font stack of the chart text in an option: the journal sans stack. A chart style replaces it at the draw.
 *
 * No family name takes quotes. The server render of the chart runtime writes the stack into a double-quoted
 * `style` attribute with no escape, and a double quote there breaks the SVG file.
 */
export const CHART_FONT_STACK = "Helvetica, Arial, sans-serif";

/**
 * The text sizes of a chart, in pixels: on the page, in the SVG and the column PNG, and in the slide PNG.
 *
 * The print size is 7 points at the column width, which is the upper bound of the Nature guide (5 to 7
 * points), at 96 pixels for each inch. The slide size reads from the back of a room at the full width of a
 * slide.
 */
export const CHART_PAGE_TEXT_PX = 12;
export const CHART_PRINT_TEXT_PX = 9.33;
export const CHART_SLIDE_TEXT_PX = 24;

/** The names of the export themes: the look of the page at the print text size, and the two journal themes. */
export const CHART_DOCUMENT_THEME_NAME = `${ECHARTS_THEME_NAME}-document`;
export const CHART_PRINT_THEME_NAME = `${ECHARTS_THEME_NAME}-print`;
export const CHART_SLIDE_THEME_NAME = `${ECHARTS_THEME_NAME}-slide`;

/** The pixel ratio of a column PNG: 300 dots for each inch, over the 96 CSS pixels of one inch. */
const COLUMN_PIXEL_RATIO = 300 / 96;

/** The size of one chart export: the name of its theme, the CSS pixel box, and the millimeter box of a column. */
export type ChartExportSize = {
    readonly theme: string;
    readonly textPx: number;
    readonly widthPx: number;
    readonly heightPx: number;
    readonly widthMm?: number;
    readonly heightMm?: number;
    readonly pixelRatio: number;
    readonly label: string;
};

/**
 * The export sizes of a chart: the single journal column, the double journal column, and a 16:9 slide.
 *
 * A column states its box in millimeters and in CSS pixels at 96 pixels for each inch: 89 × 67 mm is 336 ×
 * 253 px, and 183 × 92 mm is 692 × 348 px. The column PNG draws at a pixel ratio of 3.125, which is 300 DPI,
 * thus the single column is 1050 px wide. The slide draws at 1920 × 1080 px at a ratio of one. The columns
 * read the print text size, and the slide reads the slide text size.
 */
export const CHART_EXPORT_SIZES = {
    single: {
        theme: CHART_PRINT_THEME_NAME,
        textPx: CHART_PRINT_TEXT_PX,
        widthPx: 336,
        heightPx: 253,
        widthMm: 89,
        heightMm: 67,
        pixelRatio: COLUMN_PIXEL_RATIO,
        label: "89 mm",
    },
    double: {
        theme: CHART_PRINT_THEME_NAME,
        textPx: CHART_PRINT_TEXT_PX,
        widthPx: 692,
        heightPx: 348,
        widthMm: 183,
        heightMm: 92,
        pixelRatio: COLUMN_PIXEL_RATIO,
        label: "183 mm",
    },
    slide: { theme: CHART_SLIDE_THEME_NAME, textPx: CHART_SLIDE_TEXT_PX, widthPx: 1920, heightPx: 1080, pixelRatio: 1, label: "16:9" },
} as const satisfies Record<string, ChartExportSize>;

/** The height that each further row of facet panels adds to the chart body, in pixels. */
export const FACET_ROW_PX = 360;

/** The band at the top of a chart where a client draws its chart controls, in pixels. A figure that fills its body starts under it. */
export const CHART_CONTROLS_BAND_PX = 29;

/** The largest chart body, in pixels. A figure of more rows than this height holds hides a name that overlaps its neighbor. */
export const CHART_BODY_MAX_PX = 1480;

/**
 * The width of the chart body on a page, in pixels: the sheet of a report less its padding and the padding of the card.
 * A derivation that fits its category labels to the page measures them against this width.
 */
export const CHART_PAGE_WIDTH_PX = 600;

/** The size of a chart on a page: the page theme, at the width of the page or of a figure of a fixed size. */
export function chartPageSize(heightPx: number, widthPx: number = CHART_PAGE_WIDTH_PX): ChartExportSize {
    return { theme: ECHARTS_THEME_NAME, textPx: CHART_PAGE_TEXT_PX, widthPx, heightPx, pixelRatio: 1, label: "page" };
}

/** The size of a chart in a document: the double column, in the look of the page. */
export function chartDocumentSize(bodyPx: number): ChartExportSize {
    return { ...exportSizeFor(CHART_EXPORT_SIZES.double, bodyPx), theme: CHART_DOCUMENT_THEME_NAME };
}

/** The largest height of a journal figure: 170 mm, the full page depth of the Nature guide. */
export const CHART_EXPORT_MAX_HEIGHT_MM = 170;

/** The CSS pixels of one millimeter, at 96 pixels for each inch. */
const PX_PER_MM = 96 / 25.4;

/**
 * The export size of a chart whose body is taller than the default body.
 *
 * A column export keeps its width, and its height grows in the ratio of the body to the default body, thus a
 * row of the figure keeps its share of the height in the export. The height stops at the journal maximum. A
 * slide keeps its 16:9 box, and a chart of the default body keeps each size.
 */
export function exportSizeFor(size: ChartExportSize, bodyPx: number): ChartExportSize {
    if (bodyPx <= CHART_BODY_PX || size.heightMm === undefined) return size;
    const heightPx = Math.min(Math.floor(CHART_EXPORT_MAX_HEIGHT_MM * PX_PER_MM), Math.round((size.heightPx * bodyPx) / CHART_BODY_PX));
    return { ...size, heightPx, heightMm: Math.round(heightPx / PX_PER_MM) };
}

/**
 * The near-black ink of a chart: the text, the two axis lines, and the stroke of an interval.
 *
 * A journal figure draws its frame and its text in one dark ink, thus the page and the export read alike.
 */
export const CHART_INK = "#222222";

/**
 * The categorical palette of a chart: the Okabe-Ito set, in the order blue, vermilion, bluish green,
 * orange, reddish purple, sky blue, yellow, and black.
 *
 * The set is public and colorblind-safe: no two hues differ by a red-green difference alone. A series that
 * names no color takes the next hue of this order.
 */
export const CHART_PALETTE = ["#0072b2", "#d55e00", "#009e73", "#e69f00", "#cc79a7", "#56b4e9", "#f0e442", "#000000"] as const;

/**
 * The categorical palette of a chart that draws more than eight categories: the eight hues of the Okabe-Ito
 * set in their order, then sixteen more hues. Each hue differs from its neighbors in hue or in lightness, and
 * no hue is near white. The order is fixed, thus one category count gives one set of colors on every chart.
 *
 * Past eight categories no palette stays safe for each color-vision deficiency, thus the colors carry the
 * categories and the legend names them.
 */
export const CHART_WIDE_PALETTE = [
    ...CHART_PALETTE,
    "#875692",
    "#8db600",
    "#be0032",
    "#a1caf1",
    "#882d17",
    "#17becf",
    "#f99379",
    "#604e97",
    "#dcd300",
    "#b3446c",
    "#2b3d26",
    "#e68fac",
    "#654522",
    "#c2b280",
    "#e7298a",
    "#7fc97f",
] as const;

/**
 * The stroke of a guide line: a thin gray dash. A guide is a reference and never a plotted value, thus it
 * reads behind the data.
 */
export const GUIDE_LINE_COLOR = "#8c8c8c";
export const GUIDE_LINE_WIDTH_PX = 1;

/** The category of the rows that hold none. An app compares a category with it, for example to translate it. */
export const NO_GROUP_NAME = "No group";

/** Each group is one series or more, with its entry in the legend. Measured in the memory of a decode worker, as the marks of `mark-limits.ts`. */
export const MOST_GROUPS = 1_000;

/** The one focus color of a chart. It is the first hue of the palette, thus a focus reads as the lead series. */
export const FOCUS_CHART_COLOR = CHART_PALETTE[0];

/**
 * The sequential ramp of a continuous color: the ten stops of viridis, dark to light. A continuous scale maps
 * the low value to `#440154` and the high value to `#fde725`.
 */
export const SEQUENTIAL_RAMP = ["#440154", "#482777", "#3e4989", "#31688e", "#26828e", "#1f9e89", "#35b779", "#6ece58", "#b5de2b", "#fde725"] as const;

/**
 * The diverging ramp of a continuous color: the palette blue through a near-white to the palette vermilion.
 * The derivation centers the ramp on zero, thus the near-white stop marks no change.
 */
export const DIVERGING_RAMP = [CHART_PALETTE[0], "#f7f7f7", CHART_PALETTE[1]] as const;

/** The white of an option: the gap between two cells, the halo of a text, and the ground of a label. A chart style gives its ground for it. */
export const CHART_GROUND = "#ffffff";

/** The smallest and the largest symbol of a `size` channel, in pixels. */
export const SIZE_CHANNEL_RANGE_PX = [6, 24] as const;

/**
 * The band at the right edge of a chart that a continuous color scale takes, in percent of the width. The plot
 * leaves the band free, and the title of the scale in an export wraps into it.
 */
export const COLOR_SCALE_BAND_PCT = 18;

/**
 * The largest count of slots of one chart, where a slot is one pair of a category and a group. A stacked form,
 * a radar, a violin, and a heatmap lay out one slot for each pair, thus the bound holds their grids to a size
 * that a reader reads and that the render holds in memory.
 */
export const CHART_SLOT_LIMIT = 100_000;

/**
 * The largest count of bars that carry a value label, counted across the series of one chart.
 *
 * A label on each of a few bars reads as the exact value beside the bar. Past this count the labels crowd
 * each other, and the axis reads better alone.
 */
export const BAR_VALUE_LABEL_LIMIT = 12;

/**
 * The largest count of facet panels of one chart, and the count of panels in one row.
 *
 * A small multiple compares its panels at a glance. Past twelve panels each panel is too small to read, and
 * a derived table of fewer groups serves the reader better.
 */
export const FACET_PANEL_LIMIT = 12;
export const FACET_COLUMNS = 3;

/**
 * The muted chart color, beside the palette of the theme.
 *
 * A null category states no finding, thus it must recede behind the categories that do.
 */
export const MUTED_CHART_COLOR = "#94a3b8";

/**
 * The symbol ladder of a scatter, as one row count and one symbol size for each tier.
 *
 * A sparse scatter keeps the symbol of the chart runtime. Past the hover count the points sit close, thus
 * the series takes a larger symbol and a point stays hoverable. Past the crowd count the plot is a cloud.
 * A larger symbol paints one blob there, thus the series takes a small symbol at a reduced opacity. The
 * shape of the cloud then reads. Per-point hover is lost in a crowd, and shape legibility wins.
 */
export const SCATTER_HOVER_ROWS = 2000;

/** The symbol size of a scatter past the hover count. The ECharts default is 10, thus a point grows one step. */
export const SCATTER_HOVER_SYMBOL_SIZE = 12;

/** The row count from which a scatter recedes into a cloud. */
export const SCATTER_CROWD_ROWS = 10000;

/** The symbol size of a crowded scatter. It matches the outlier dot of a box plot. */
export const SCATTER_CROWD_SYMBOL_SIZE = 4;

/** The opacity of a crowded scatter point. An overlap then reads darker than a lone point. */
export const SCATTER_CROWD_OPACITY = 0.5;

/**
 * The look of a chart: the ink of the plot, the text and the axis lines around it, its ground, its font, and its tooltip.
 *
 * An option states its colors in the constants of this module, thus it draws with no style too. `drawableOption` replaces
 * each constant with the color of the style. `colors` gives the color that stands for each other constant, and a constant
 * that it does not hold stays.
 */
export type ChartStyle = {
    readonly fontFamily: string;
    /** The text and the marks inside the plot. */
    readonly ink: string;
    /** The text around the plot: the ticks, the names of the axes, and the legend. */
    readonly quiet: string;
    readonly axisLine: string;
    readonly ground: string;
    /** The chart runtime picks the color and the halo of a label with no color of its own after it. */
    readonly dark: boolean;
    readonly tooltip: { readonly ground: string; readonly line: string; readonly text: string };
    readonly colors: Readonly<Record<string, string>>;
};

/** The look of a figure in a journal, for a figure file that a script writes: Helvetica and one near-black ink. */
export const JOURNAL_CHART_STYLE: ChartStyle = {
    fontFamily: CHART_FONT_STACK,
    ink: CHART_INK,
    quiet: CHART_INK,
    axisLine: CHART_INK,
    ground: CHART_GROUND,
    dark: false,
    tooltip: { ground: "#ffffff", line: "#e5e7eb", text: "#374151" },
    colors: {},
};

/** The light web of a radar. The web is the coordinate of the radar, thus it stays and recedes. */
const CHART_RADAR_WEB = "#d4d4d4";

const PAGE_CHART_FONT = `Inter, ${CHART_FONT_STACK}`;

/** The look of a chart on the light sheet of a report. */
export const LIGHT_CHART_STYLE: ChartStyle = {
    fontFamily: PAGE_CHART_FONT,
    ink: "#111827",
    quiet: "#6b7280",
    axisLine: "#9ca3af",
    ground: "#ffffff",
    dark: false,
    tooltip: { ground: "#ffffff", line: "#e5e7eb", text: "#374151" },
    colors: {},
};

/**
 * The look of a chart on the dark sheet of a report. A color that carries data keeps its hue, and it has a contrast of 3:1
 * or more on the sheet. A color that carries none recedes into the sheet.
 */
export const DARK_CHART_STYLE: ChartStyle = {
    fontFamily: PAGE_CHART_FONT,
    ink: "#e6e7ea",
    quiet: "#8a8f98",
    axisLine: "#4b4f5a",
    ground: "#15161a",
    dark: true,
    tooltip: { ground: "#1a1b21", line: "#2a2c33", text: "#c2c6ce" },
    colors: {
        "#0072b2": "#3a93d6",
        "#d55e00": "#e8743b",
        "#009e73": "#17b08a",
        "#000000": "#c9ccd2",
        "#875692": "#a870b5",
        "#be0032": "#e0405f",
        "#882d17": "#b4553c",
        "#604e97": "#8172c4",
        "#b3446c": "#d0608f",
        "#2b3d26": "#5f7f55",
        "#654522": "#a5794a",
        "#440154": "#6e4a8e",
        "#482777": "#665a9e",
        "#3e4989": "#5c6aa6",
        "#31688e": "#4f7aa6",
        "#26828e": "#3a8a9c",
        "#f7f7f7": "#343842",
        "#000080": "#5f6bea",
        "#9632b8": "#ba62da",
        "#1f4fd8": "#6f92ff",
        [MUTED_CHART_COLOR]: "#565b67",
        [GUIDE_LINE_COLOR]: "#6d727d",
        "#e0e0e0": "#2a2d35",
        [CHART_RADAR_WEB]: "#3a3d46",
        "#d3d3d3": "#3a3d46",
    },
};

/** The color that a style gives for a color of an option. */
export function styledColor(color: string, style: ChartStyle): string {
    if (color === CHART_INK) return style.ink;
    if (color === CHART_GROUND) return style.ground;
    return Object.hasOwn(style.colors, color) ? (style.colors[color] ?? color) : color;
}

type ChartAxisTheme = {
    axisLine: { show: boolean; lineStyle: { color: string; width: number } };
    axisTick: { show: boolean; inside: boolean; lineStyle: { color: string; width: number } };
    axisLabel: { color: string; fontSize: number };
    splitLine: { show: boolean; lineStyle: { color: string } };
    nameTextStyle: { color: string; fontSize: number };
};

type ChartTheme = {
    darkMode: boolean;
    color: string[];
    backgroundColor: string;
    textStyle: { fontFamily: string; fontSize: number; color: string };
    title: { show: boolean };
    legend: {
        bottom: number;
        borderWidth: number;
        textStyle: { fontFamily: string; fontSize: number; color: string };
        itemGap: number;
        itemWidth: number;
        itemHeight: number;
    };
    grid: { left: number; right: number; top: number; bottom: number; containLabel: boolean };
    tooltip: { backgroundColor: string; borderColor: string; textStyle: { color: string; fontSize: number }; extraCssText: string };
    categoryAxis: ChartAxisTheme;
    valueAxis: ChartAxisTheme;
    logAxis: ChartAxisTheme;
    timeAxis: ChartAxisTheme;
    boxplot: { itemStyle: { color: string } };
    visualMap: { textStyle: { fontFamily: string; fontSize: number; color: string } };
    radar: {
        axisName: { color: string; fontSize: number };
        axisLine: { lineStyle: { color: string } };
        splitLine: { lineStyle: { color: string } };
        splitArea: { show: boolean };
    };
};

/**
 * The theme of a chart, at one text size and in one style.
 *
 * The left and the bottom axis lines show, with ticks outside the plot. There is no grid line, no frame around the
 * legend, and no toolbox, because a file carries none and a page adds its own.
 *
 * The chart runtime reads the style of an axis by its type, thus each of the four axis types carries the same
 * style. The text size scales the text alone.
 */
export function chartTheme(textPx: number, style: ChartStyle): ChartTheme {
    const { ink, quiet, axisLine, fontFamily, tooltip } = style;
    const web = styledColor(CHART_RADAR_WEB, style);
    const axis = {
        axisLine: { show: true, lineStyle: { color: axisLine, width: CHART_AXIS_LINE_PX } },
        axisTick: { show: true, inside: false, lineStyle: { color: axisLine, width: CHART_AXIS_LINE_PX } },
        axisLabel: { color: quiet, fontSize: textPx },
        // No axis shows a grid line, and a figure with lanes turns its lines on.
        splitLine: { show: false, lineStyle: { color: web } },
        nameTextStyle: { color: quiet, fontSize: textPx },
    };
    // A value axis draws its line at the edge of the plot, thus the left and the bottom lines frame the figure.
    // A category axis keeps its line on the zero of the value axis, thus a bar stands on a zero baseline.
    const valueAxis = { ...axis, axisLine: { ...axis.axisLine, onZero: false } };
    return {
        darkMode: style.dark,
        color: CHART_PALETTE.map((color) => styledColor(color, style)),
        backgroundColor: "transparent",
        textStyle: { fontFamily, fontSize: textPx, color: ink },
        title: { show: false },
        legend: {
            bottom: 0,
            borderWidth: 0,
            textStyle: { fontFamily, fontSize: textPx, color: quiet },
            itemGap: 16,
            itemWidth: textPx,
            itemHeight: textPx,
        },
        grid: { left: 60, right: 24, top: 24, bottom: 48, containLabel: false },
        tooltip: {
            backgroundColor: tooltip.ground,
            borderColor: tooltip.line,
            textStyle: { color: tooltip.text, fontSize: 12 },
            extraCssText: "border-radius: 6px; box-shadow: 0 4px 12px rgba(0,0,0,0.12);",
        },
        categoryAxis: axis,
        valueAxis,
        logAxis: valueAxis,
        timeAxis: valueAxis,
        // The chart runtime fills a box with white where nothing states its fill.
        boxplot: { itemStyle: { color: style.ground } },
        visualMap: { textStyle: { fontFamily, fontSize: textPx, color: quiet } },
        radar: {
            axisName: { color: quiet, fontSize: textPx },
            axisLine: { lineStyle: { color: web } },
            splitLine: { lineStyle: { color: web } },
            splitArea: { show: false },
        },
    };
}

/** The width of the two axis lines and of their ticks, in pixels. */
const CHART_AXIS_LINE_PX = 1.5;

/** One registered theme: its name, its text size, and its style. */
export type ChartThemeEntry = { readonly name: string; readonly textPx: number; readonly style: ChartStyle };

/** The registered themes. `registerChartParts` registers each one, and a draw names one. */
export const CHART_THEMES: readonly ChartThemeEntry[] = [
    { name: ECHARTS_THEME_NAME, textPx: CHART_PAGE_TEXT_PX, style: LIGHT_CHART_STYLE },
    { name: ECHARTS_DARK_THEME_NAME, textPx: CHART_PAGE_TEXT_PX, style: DARK_CHART_STYLE },
    { name: CHART_DOCUMENT_THEME_NAME, textPx: CHART_PRINT_TEXT_PX, style: LIGHT_CHART_STYLE },
    { name: CHART_PRINT_THEME_NAME, textPx: CHART_PRINT_TEXT_PX, style: JOURNAL_CHART_STYLE },
    { name: CHART_SLIDE_THEME_NAME, textPx: CHART_SLIDE_TEXT_PX, style: JOURNAL_CHART_STYLE },
];

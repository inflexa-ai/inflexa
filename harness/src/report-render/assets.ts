/**
 * The files that the exports and the pictures of a report read: the fonts and the scripts of the HTML file, and
 * the WASM file and the fonts of the picture library.
 *
 * Each entry names a file name and the module specifier of its source. The harness resolves the specifier against its own
 * installation. A host with no `node_modules` tree, for example a compiled binary, ships the bytes of each entry and
 * binds its own lookup.
 */

export type ReportAsset = {
    readonly file: string;
    readonly specifier: string;
};

/** The lookup of the file of one asset. It maps a module specifier onto an absolute path, and it throws for an absent one. */
export type ResolveReportAsset = (specifier: string) => string;

/** The sans font. The file is the latin subset of the variable font, thus one file carries each weight. */
export const SANS_FONT_ASSET: ReportAsset = {
    file: "space-grotesk-latin-wght-normal.woff2",
    specifier: "@fontsource-variable/space-grotesk/files/space-grotesk-latin-wght-normal.woff2",
};

/**
 * The mono font at weight 400, for the body of a data cell.
 *
 * Fontsource publishes no variable IBM Plex Mono, thus each weight is a separate file and a separate entry.
 * The identity uses four weights: 400 for a data cell, 500 for a tag, 600 for a table header and a badge,
 * and 700 for a metric value.
 */
export const MONO_FONT_400_ASSET: ReportAsset = {
    file: "ibm-plex-mono-latin-400-normal.woff2",
    specifier: "@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-400-normal.woff2",
};

/** The mono font at weight 500, for a tag and a stat-card label. */
export const MONO_FONT_500_ASSET: ReportAsset = {
    file: "ibm-plex-mono-latin-500-normal.woff2",
    specifier: "@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-500-normal.woff2",
};

/** The mono font at weight 600, for a table header, a section label, and the panel badge. */
export const MONO_FONT_600_ASSET: ReportAsset = {
    file: "ibm-plex-mono-latin-600-normal.woff2",
    specifier: "@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-600-normal.woff2",
};

/** The mono font at weight 700, for a metric value. */
export const MONO_FONT_700_ASSET: ReportAsset = {
    file: "ibm-plex-mono-latin-700-normal.woff2",
    specifier: "@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-700-normal.woff2",
};

/** The chart runtime of the HTML file: the published browser script of the version that the harness draws with. */
export const CHART_RUNTIME_ASSET: ReportAsset = {
    file: "echarts.min.js",
    specifier: "echarts/dist/echarts.min.js",
};

/** The script of the HTML file. The build of the harness bundles it from `page-script.ts` (`scripts/bundle-page.ts`). */
export const PAGE_SCRIPT_ASSET: ReportAsset = {
    file: "report-page.js",
    specifier: "@inflexa-ai/harness/report-render/page-bundle.js",
};

/** The picture library: one WASM file for each platform. */
export const PICTURE_WASM_ASSET: ReportAsset = {
    file: "resvg.wasm",
    specifier: "@resvg/resvg-wasm/index_bg.wasm",
};

/** The fonts of a picture. Arimo has the metrics of the Arial that a chart names. */
export const PICTURE_FONT_ASSETS: readonly ReportAsset[] = [
    { file: "arimo-400.ttf", specifier: "@expo-google-fonts/arimo/400Regular/Arimo_400Regular.ttf" },
    { file: "arimo-700.ttf", specifier: "@expo-google-fonts/arimo/700Bold/Arimo_700Bold.ttf" },
];

/** Each asset that a host with no installation ships. */
export const REPORT_ASSETS: readonly ReportAsset[] = [
    SANS_FONT_ASSET,
    MONO_FONT_400_ASSET,
    MONO_FONT_500_ASSET,
    MONO_FONT_600_ASSET,
    MONO_FONT_700_ASSET,
    CHART_RUNTIME_ASSET,
    PAGE_SCRIPT_ASSET,
    PICTURE_WASM_ASSET,
    ...PICTURE_FONT_ASSETS,
];

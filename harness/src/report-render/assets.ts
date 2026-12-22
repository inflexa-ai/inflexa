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

/** The font of the page and of its charts. The file is the latin subset of the variable font, thus one file carries each weight. */
export const SANS_FONT_ASSET: ReportAsset = {
    file: "inter-latin-wght-normal.woff2",
    specifier: "@fontsource-variable/inter/files/inter-latin-wght-normal.woff2",
};

/** The font of the chain of a source. */
export const MONO_FONT_ASSET: ReportAsset = {
    file: "jetbrains-mono-latin-wght-normal.woff2",
    specifier: "@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2",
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

/** Inter as TTF files, for the Word file and for a picture. Neither one reads a WOFF2 or a variable font. */
export const DOCUMENT_FONT_ASSETS = {
    regular: { file: "inter-400.ttf", specifier: "@expo-google-fonts/inter/400Regular/Inter_400Regular.ttf" },
    bold: { file: "inter-700.ttf", specifier: "@expo-google-fonts/inter/700Bold/Inter_700Bold.ttf" },
} as const satisfies Record<string, ReportAsset>;

/** The fonts of a picture. Arimo has the metrics of the Arial that a journal figure names. */
export const PICTURE_FONT_ASSETS: readonly ReportAsset[] = [
    DOCUMENT_FONT_ASSETS.regular,
    DOCUMENT_FONT_ASSETS.bold,
    { file: "arimo-400.ttf", specifier: "@expo-google-fonts/arimo/400Regular/Arimo_400Regular.ttf" },
    { file: "arimo-700.ttf", specifier: "@expo-google-fonts/arimo/700Bold/Arimo_700Bold.ttf" },
];

/** Each asset that a host with no installation ships. */
export const REPORT_ASSETS: readonly ReportAsset[] = [
    SANS_FONT_ASSET,
    MONO_FONT_ASSET,
    CHART_RUNTIME_ASSET,
    PAGE_SCRIPT_ASSET,
    PICTURE_WASM_ASSET,
    ...PICTURE_FONT_ASSETS,
];

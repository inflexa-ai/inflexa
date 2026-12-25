/**
 * A web client draws a report view, and keeps the view of a tab, with the modules of this list. The test bundles each one for a browser, and it runs
 * the bundle with no Node global.
 */

import { describe, expect, it } from "bun:test";
import { builtinModules } from "node:module";
import { join } from "node:path";
import { compileFunction } from "node:vm";
import * as echarts from "echarts";

import type * as ChartExport from "../chart-export.js";
import { CHART_EXPORT_SIZES } from "../design.js";
import { FIXTURE_DOCUMENT, FIXTURE_VALUES, readFixtureFigure } from "../fixture.js";
import { buildReportView } from "../build-view.js";
import { renderChartSvg } from "../chart-export.js";
import type * as References from "../references.js";
import { ReferenceLedger } from "../references.js";
import { walkBlocks } from "../../report-model/block-walk.js";

const BROWSER_MODULES = [
    "contracts/cell-draw-order",
    "contracts/report-blocks",
    "contracts/report-reference",
    "contracts/report-view",
    "contracts/table-cell",
    "contracts/turn-references",
    "contracts/view",
    "report-render/change-column",
    "report-render/chart",
    "report-render/chart-draw",
    "report-render/chart-export",
    "report-render/chart-renderers",
    "report-render/chart-zoom",
    "report-render/derive-view",
    "report-render/design",
    "report-render/number-format",
    "report-render/references",
    "report-render/report-text",
    "report-render/view-facts",
    "report-render/view-rows",
    "report-render/workbench-chart",
];

type Bundle = { readonly code: string; readonly nodeModules: readonly string[] };

async function bundleOf(module: string): Promise<Bundle> {
    const nodeModules: string[] = [];
    const built = await Bun.build({
        entrypoints: [join(import.meta.dir, "../..", `${module}.ts`)],
        target: "browser",
        format: "cjs",
        plugins: [
            {
                name: "node-modules",
                setup(build) {
                    // oxlint-disable-next-line eslint-js/no-restricted-syntax -- a plugin of the bundler takes a pattern, and this one takes each import
                    build.onResolve({ filter: /.*/ }, ({ path, importer }) => {
                        if (path.startsWith("node:") || builtinModules.includes(path)) nodeModules.push(`${path} from ${importer}`);
                        return undefined;
                    });
                },
            },
        ],
    });
    const [output] = built.outputs;
    if (output === undefined) throw new Error(`${module} gave no bundle`);
    return { code: await output.text(), nodeModules };
}

/** The exports of a bundle that runs with no Node global. */
function run({ code }: Bundle): unknown {
    const module: { exports: unknown } = { exports: {} };
    const refuse = (name: string): never => {
        throw new Error(`a browser has no require("${name}")`);
    };
    compileFunction(code, ["module", "exports", "require", "process", "Buffer"]).call(undefined, module, module.exports, refuse, undefined, undefined);
    return module.exports;
}

describe("the modules that a browser loads", () => {
    it.each(BROWSER_MODULES)("%s imports no Node module and starts with no Node global", async (module) => {
        const bundle = await bundleOf(module);
        expect(bundle.nodeModules).toEqual([]);
        expect(run(bundle)).not.toEqual({});
    });

    it("numbers the references of the fixture and draws its chart, the same as the harness does", async () => {
        // SAFETY: the bundle holds the module that the type names.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the exports of a bundle have no static type
        const references = run(await bundleOf("report-render/references")) as typeof References;
        const inBrowser = new references.ReferenceLedger();
        const inHarness = new ReferenceLedger();
        const marks = walkBlocks(FIXTURE_DOCUMENT.sections).references.map(({ reference }) => [inBrowser.mark(reference), inHarness.mark(reference)]);
        expect(marks.length).toBeGreaterThan(0);
        for (const [browserMark, harnessMark] of marks) expect(browserMark).toBe(harnessMark);

        const view = (await buildReportView({ document: FIXTURE_DOCUMENT, values: FIXTURE_VALUES, readFigure: readFixtureFigure }))._unsafeUnwrap();
        const chart = Object.values(view.values).find((value) => value.type === "chart");
        if (chart === undefined) throw new Error("the fixture holds no chart");
        // SAFETY: the bundle holds the module that the type names.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the exports of a bundle have no static type
        const chartExport = run(await bundleOf("report-render/chart-export")) as typeof ChartExport;
        const svg = chartExport.renderChartSvg(echarts, chart.option, CHART_EXPORT_SIZES.single);
        expect(svg._unsafeUnwrap()).toBe(renderChartSvg(echarts, chart.option, CHART_EXPORT_SIZES.single)._unsafeUnwrap());
    });
});

/**
 * Bundle the script of the HTML file of a report, `src/report-render/page-script.ts`, into one classic script.
 *
 * Usage: bun scripts/bundle-page.ts. The build writes `dist/report-render/page-bundle.js`, which the asset manifest of
 * a report names.
 */

import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

export async function pageBundle(): Promise<string> {
    const built = await Bun.build({
        entrypoints: [join(ROOT, "src/report-render/page-script.ts")],
        target: "browser",
        format: "iife",
        minify: true,
    });
    const [output] = built.outputs;
    if (output === undefined) throw new Error("the page script gave no bundle");
    return output.text();
}

if (import.meta.main) await Bun.write(join(ROOT, "dist/report-render/page-bundle.js"), await pageBundle());

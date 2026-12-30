/**
 * Write the files of the design fixture or of the figure gallery, and print the path of each one: the view as JSON, the
 * HTML file, and the Word file. A person runs the script after an edit of the page, of a figure module, or of a theme.
 *
 * Usage: bun scripts/render-report.ts <fixture|gallery>
 *
 * The files land under the temporary directory of the system. The repository does not carry the gallery tables, and
 * `bun run gallery:data` makes them.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { unwrapOrThrow } from "../src/lib/result.js";
import { buildReportView, type ViewInput } from "../src/report-render/build-view.js";
import { resolveReportAssetFromInstallation } from "../src/report-render/asset-lookup.js";
import { createReportFiles } from "../src/report-render/export-files.js";
import { FIXTURE_DOCUMENT, FIXTURE_VALUES, readFixtureFigure } from "../src/report-render/fixture.js";
import { GALLERY_DATA_HINT, GALLERY_DOCUMENT, hasGalleryData, loadGallery } from "../src/report-render/gallery/gallery.js";

async function inputOf(name: string | undefined): Promise<ViewInput> {
    if (name === "fixture") return { document: FIXTURE_DOCUMENT, values: FIXTURE_VALUES, readFigure: readFixtureFigure };
    if (name !== "gallery") throw new Error("Usage: bun scripts/render-report.ts <fixture|gallery>");
    if (!hasGalleryData()) throw new Error(GALLERY_DATA_HINT);
    const loaded = await loadGallery();
    if (loaded.isErr()) throw new Error(`The gallery did not load: ${JSON.stringify(loaded.error)}`);
    return { document: GALLERY_DOCUMENT, values: loaded.value.values, readFigure: readFixtureFigure };
}

const name = process.argv[2];
const built = await buildReportView(await inputOf(name));
if (built.isErr()) throw new Error(`The view did not build: ${JSON.stringify(built.error)}`);

const dir = join(tmpdir(), `inflexa-report-${String(name)}`);
await mkdir(dir, { recursive: true });
const files = createReportFiles(resolveReportAssetFromInstallation);
const contents = {
    "report.json": JSON.stringify(built.value),
    "report.html": unwrapOrThrow(await files.html(built.value)),
    "report.docx": unwrapOrThrow(await files.docx(built.value)),
};
for (const [file, content] of Object.entries(contents)) {
    const path = join(dir, file);
    await writeFile(path, content);
    console.log(path);
}
// The idle decode worker keeps the process open.
process.exit(0);

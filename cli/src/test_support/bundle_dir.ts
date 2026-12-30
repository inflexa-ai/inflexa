import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

import { parsedJson } from "./json.ts";

/** The confirmed proof bundle of the kernel, with the trust file and the receipts that belong to it. */
export const logServiceFixture = parsedJson(
    readFileSync(new URL("../../../prov-kernel/src/__fixtures__/log-service-bundle.json", import.meta.url), "utf8"),
    z.strictObject({
        trust: z.looseObject({}),
        receipts: z.array(z.string()),
        files: z.record(z.string(), z.string()),
    }),
);

/** Write a proof bundle, a `path -> text` map, into the folder `dir`. A path with `null` is left out. */
export function writeBundleDir(dir: string, files: Record<string, string | null>): void {
    for (const [rel, text] of Object.entries(files)) {
        if (text === null) continue;
        const abs = join(dir, ...rel.split("/"));
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, text, "utf8");
    }
}

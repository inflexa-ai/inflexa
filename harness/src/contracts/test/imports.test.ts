import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

const CONTRACTS = join(import.meta.dir, "..");
const PACKAGE = "@inflexa-ai/harness";

/** The shared import pipeline runs the code of the catalog in a browser (the spec `harness-embedder-exports`). */
const PIPELINE = "customization-import";

/** The imports of a module of `contracts/` that load a module of the harness outside, or the pipeline, which loads some. The transpiler drops an import of a type. */
function outsideOf(module: string, source: string): string[] {
    const imports = new Bun.Transpiler({ loader: "ts" }).scanImports(source).map(({ path }) => path);
    return imports.filter((name) => {
        if (name === PACKAGE || name.startsWith(`${PACKAGE}/`)) return true;
        if (!name.startsWith(".")) return false;
        const target = relative(CONTRACTS, join(CONTRACTS, dirname(module), name));
        return target.startsWith("..") || target.startsWith(PIPELINE);
    });
}

test("the contracts load no module of the harness outside contracts/, but for the import pipeline", async () => {
    const modules = [...new Bun.Glob("**/*.ts").scanSync(CONTRACTS)].filter((path) => !path.startsWith("test/") && !path.includes("/test/"));

    const outside = await Promise.all(modules.map(async (path) => ({ path, names: outsideOf(path, await readFile(join(CONTRACTS, path), "utf8")) })));

    expect(modules).toContain("turn-references.ts");
    expect(outside.filter(({ names }) => names.length > 0).map(({ path }) => path)).toEqual([`${PIPELINE}.ts`]);
});

test.each([
    ["view.ts", "../lib/logger.js", true],
    ["schemas/index.ts", "../../lib/logger.js", true],
    ["view.ts", "@inflexa-ai/harness/lib/logger.js", true],
    ["view.ts", "./customization-import.js", true],
    ["view.ts", "./customization-import", true],
    ["schemas/index.ts", "../customization-import.js", true],
    ["schemas/index.ts", "../view.js", false],
    ["view.ts", "@inflexa-ai/harness-client", false],
    ["view.ts", "zod", false],
])("%s with an import of %s loads something outside: %p", (module, name, isOutside) => {
    expect(outsideOf(module, `import { a } from "${name}"; export const b = a;`)).toEqual(isOutside ? [name] : []);
    expect(outsideOf(module, `import type { A } from "${name}"; export type B = A;`)).toEqual([]);
});

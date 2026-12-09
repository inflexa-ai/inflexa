import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";

import { BUILTIN_AGENTS } from "../../catalog/builtins.js";
import { BUILTIN_AGENT_INFO } from "../builtins.js";

describe("the built-in agents for a host", () => {
    it("are the built-in agents of the harness without the prompt", () => {
        expect(BUILTIN_AGENT_INFO).toEqual(BUILTIN_AGENTS.map(({ prompt: _prompt, defaultMaxSteps: _steps, ...info }) => info));
    });

    it("import no Node module and no package at runtime", () => {
        const packages = new Set<string>();
        const seen = new Set<string>();
        // The transpiler drops each type-only import, thus the scan gives the imports that run.
        const transpiler = new Bun.Transpiler({ loader: "ts" });
        const walk = (file: string): void => {
            if (seen.has(file)) return;
            seen.add(file);
            for (const { path } of transpiler.scanImports(readFileSync(file, "utf8"))) {
                if (path.startsWith(".")) walk(normalize(join(dirname(file), path.endsWith(".js") ? `${path.slice(0, -".js".length)}.ts` : path)));
                else packages.add(path);
            }
        };
        walk(join(import.meta.dir, "..", "builtins.ts"));
        expect([...packages]).toEqual([]);
    });
});

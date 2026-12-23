import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const vectorFiles = (directory: string): string[] =>
    readdirSync(directory)
        .filter((name) => name.endsWith(".json"))
        .sort();

// The deltas of this file come from the events of the kernel, thus a program with no code of the kernel cannot make it.
const FROM_THE_KERNEL = "fold.json";

test("the program makes each other committed vector file, with no code of the kernel", () => {
    const copy = mkdtempSync(join(tmpdir(), "prov-vectors-"));
    try {
        // Outside the package, an import of the kernel or of a dependency fails. Without `--no-install`, Bun takes the package from its cache.
        cpSync(join(root, "scripts/vectors"), join(copy, "program"), { recursive: true });
        const run = Bun.spawnSync([process.execPath, "--no-install", join(copy, "program/generate.mjs"), copy]);
        expect(run.stderr.toString()).toBe("");
        expect(run.exitCode).toBe(0);
        const committed = join(root, "vectors");
        const made = vectorFiles(committed).filter((name) => name !== FROM_THE_KERNEL);
        expect(vectorFiles(copy)).toEqual(made);
        // `Buffer.equals` and not `toEqual`: a difference prints a name, not a file of one megabyte.
        for (const name of made) expect([name, readFileSync(join(copy, name)).equals(readFileSync(join(committed, name)))]).toEqual([name, true]);
    } finally {
        rmSync(copy, { recursive: true });
    }
});

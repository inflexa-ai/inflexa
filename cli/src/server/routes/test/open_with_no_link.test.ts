import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openWithNoLink } from "../files.ts";

let root = "";

beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-analysis-links-")));
    for (const folder of ["data", "other"]) mkdirSync(join(root, folder));
    writeFileSync(join(root, "data", "a.csv"), "inside");
    writeFileSync(join(root, "other", "a.csv"), "other!");
});

afterEach(() => {
    rmSync(root, { recursive: true, force: true });
});

async function textOf(path: string): Promise<string> {
    const file = await openWithNoLink(path);
    try {
        const buffer = Buffer.alloc(6);
        await file.read(buffer, 0, 6, 0);
        return buffer.toString();
    } finally {
        await file.close();
    }
}

describe("openWithNoLink", () => {
    test("opens a file, and a folder", async () => {
        expect(await textOf(join(root, "data", "a.csv"))).toBe("inside");
        const folder = await openWithNoLink(join(root, "data"));
        expect((await folder.stat({ bigint: true })).isDirectory()).toBe(true);
        await folder.close();
    });

    test("fails with ELOOP when a link replaced the file, or a folder above it", async () => {
        const path = join(root, "data", "a.csv");
        rmSync(path);
        symlinkSync(join(root, "other", "a.csv"), path);
        await expect(openWithNoLink(path)).rejects.toMatchObject({ code: "ELOOP" });
        renameSync(join(root, "data"), join(root, "moved"));
        symlinkSync(join(root, "other"), join(root, "data"));
        await expect(openWithNoLink(path)).rejects.toMatchObject({ code: "ELOOP" });
    });

    test("fails with ENOENT for an absent file", async () => {
        await expect(openWithNoLink(join(root, "data", "none.csv"))).rejects.toMatchObject({ code: "ENOENT" });
    });

    test("an open file stays the same file after a swap of its folder", async () => {
        const file = await openWithNoLink(join(root, "data", "a.csv"));
        renameSync(join(root, "data"), join(root, "moved"));
        symlinkSync(join(root, "other"), join(root, "data"));
        const buffer = Buffer.alloc(6);
        await file.read(buffer, 0, 6, 0);
        await file.close();
        expect(buffer.toString()).toBe("inside");
    });
});

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ensureDir } from "../util.ts";

let root: string;

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "inflexa-ensure-dir-"));
});

afterEach(() => {
    rmSync(root, { recursive: true, force: true });
});

describe("ensureDir", () => {
    test("makes the parent folders of a path two folders deep, and not the path itself", () => {
        const path = join(root, "a", "b", "primary.db");

        ensureDir(path);

        expect(statSync(join(root, "a", "b")).isDirectory()).toBe(true);
        expect(existsSync(path)).toBe(false);
    });

    test("an existing folder is not an error", () => {
        const path = join(root, "a", "b", "primary.db");
        ensureDir(path);

        expect(() => ensureDir(path)).not.toThrow();
        expect(statSync(join(root, "a", "b")).isDirectory()).toBe(true);
    });

    test("makes the folders in the process, because win32 has no mkdir program", () => {
        const spawn = spyOn(Bun, "spawnSync");
        try {
            ensureDir(join(root, "a", "b", "primary.db"));
            expect(spawn.mock.calls.length).toBe(0);
        } finally {
            spawn.mockRestore();
        }
    });

    test("a parent that cannot be made is not an error: the open of the database reports it", () => {
        const blocker = join(root, "file");
        writeFileSync(blocker, "x");

        expect(() => ensureDir(join(blocker, "sub", "primary.db"))).not.toThrow();
    });
});

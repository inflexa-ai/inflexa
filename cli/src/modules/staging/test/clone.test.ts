import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DEFAULT_CLONE_OPTS, probedClone, stageFromDescriptor, type CloneCall } from "../clone.ts";

let top = "";
let staging = "";

beforeEach(() => {
    top = mkdtempSync(join(tmpdir(), "inflexa-clone-"));
    staging = join(top, ".staging");
    mkdirSync(staging, { mode: 0o700 });
});

afterEach(() => {
    rmSync(top, { recursive: true, force: true });
});

function sha256(bytes: Buffer): string {
    return createHash("sha256").update(bytes).digest("hex");
}

/** Stage the file at `path` through its open descriptor, as a pass does. */
async function stage(path: string, clone = DEFAULT_CLONE_OPTS) {
    const handle = await open(path, "r");
    try {
        const { size } = await handle.stat();
        return await stageFromDescriptor(handle, size, staging, "t1", clone);
    } finally {
        await handle.close();
    }
}

describe("stageFromDescriptor", () => {
    test("stages the bytes of the open descriptor with their hash, by a clone where the file system clones", async () => {
        const bytes = Buffer.from("gene,count\nTP53,12\n".repeat(1000));
        writeFileSync(join(top, "counts.csv"), bytes);
        const staged = (await stage(join(top, "counts.csv")))._unsafeUnwrap();
        expect(readFileSync(join(staging, "t1"))).toEqual(bytes);
        expect(staged).toMatchObject({ size: bytes.length, sha256: sha256(bytes) });
        // APFS clones; ext4 and a tmpfs of a CI runner copy. The bytes are the same in each case.
        if (process.platform === "darwin") expect(staged.cloned).toBe(true);
    });

    test("An edit in place does not change the staged bytes: the stage has its own inode", async () => {
        writeFileSync(join(top, "counts.csv"), "a,b\n1,2\n");
        (await stage(join(top, "counts.csv")))._unsafeUnwrap();
        const before = readFileSync(join(staging, "t1"));
        const file = await open(join(top, "counts.csv"), "r+");
        await file.write(Buffer.from("9"), 0, 1, 4);
        await file.close();
        expect(readFileSync(join(staging, "t1"))).toEqual(before);
        expect(statSync(join(staging, "t1")).ino).not.toBe(statSync(join(top, "counts.csv")).ino);
    });

    test("a failed load of the clone symbol gives a copy, never an error", async () => {
        const bytes = Buffer.from("x".repeat(3 * 1024 * 1024 + 7));
        writeFileSync(join(top, "big.bin"), bytes);
        const staged = (await stage(join(top, "big.bin"), { clone: null }))._unsafeUnwrap();
        expect(staged).toEqual({ cloned: false, size: bytes.length, sha256: sha256(bytes) });
        expect(readFileSync(join(staging, "t1"))).toEqual(bytes);
    });

    test("a clone that the file system refuses gives a copy", async () => {
        writeFileSync(join(top, "counts.csv"), "a\n");
        const staged = (await stage(join(top, "counts.csv"), { clone: () => Promise.resolve(false) }))._unsafeUnwrap();
        expect(staged).toEqual({ cloned: false, size: 2, sha256: sha256(Buffer.from("a\n")) });
    });

    test("the copy stops at the size of the fstat, thus bytes that a writer appends after it stay out", async () => {
        writeFileSync(join(top, "grow.log"), "1234");
        const handle = await open(join(top, "grow.log"), "r");
        writeFileSync(join(top, "grow.log"), "12345678");
        const staged = (await stageFromDescriptor(handle, 4, staging, "t1", { clone: null }))._unsafeUnwrap();
        await handle.close();
        expect(staged.size).toBe(4);
        expect(readFileSync(join(staging, "t1"), "utf8")).toBe("1234");
    });
});

describe("probedClone", () => {
    /** A clone that counts its calls and answers `clones`. */
    function counted(clones: boolean): { call: CloneCall; calls: () => number } {
        let calls = 0;
        return {
            call: () => {
                calls += 1;
                return Promise.resolve(clones);
            },
            calls: () => calls,
        };
    }

    async function stageThree(clone: ReturnType<typeof probedClone>): Promise<boolean[]> {
        const cloned: boolean[] = [];
        for (const name of ["a.csv", "b.csv", "c.csv"]) {
            writeFileSync(join(top, name), name);
            const handle = await open(join(top, name), "r");
            try {
                const staged = (await stageFromDescriptor(handle, (await handle.stat()).size, staging, name, clone.opts))._unsafeUnwrap();
                expect(readFileSync(join(staging, name), "utf8")).toBe(name);
                cloned.push(staged.cloned);
            } finally {
                await handle.close();
            }
        }
        return cloned;
    }

    test("a sources dir that cannot clone costs one probe clone, and each file is copied (scenario: A file system that cannot clone is probed once)", async () => {
        const clone = counted(false);
        const probed = probedClone(clone.call, join(top, "sources"));
        expect(await stageThree(probed)).toEqual([false, false, false]);
        expect(clone.calls()).toBe(1);
        expect(await probed.clones()).toBe(false);
    });

    test("a sources dir that clones clones each file after its one probe", async () => {
        const clone = counted(true);
        const call = probedClone(clone.call, join(top, "sources")).opts.clone;
        if (call === null) throw new Error("a probed clone of a clone is a clone");
        expect([await call(0, staging, "a"), await call(0, staging, "b")]).toEqual([true, true]);
        expect(clone.calls()).toBe(3);
    });

    test("a platform with no clone symbol makes no probe", async () => {
        const probed = probedClone(null, join(top, "sources"));
        expect(probed.opts.clone).toBeNull();
        expect(await probed.clones()).toBe(false);
    });
});

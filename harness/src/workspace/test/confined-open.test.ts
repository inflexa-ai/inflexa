import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CONFINEMENT_RULE, fromFinalPathName, listBelow, openBelow, writeBelow, type ConfinementRule } from "../confined-open.js";

let base: string;
let root: string;

beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), "confined-"));
    root = join(base, "root");
    await mkdir(join(root, "work", "d"), { recursive: true });
    await mkdir(join(base, "outside"), { recursive: true });
    await writeFile(join(root, "work", "d", "x.csv"), "inside");
    await writeFile(join(base, "outside", "x.csv"), "secret");
    // A directory that a script swapped for a symlink to a tree outside the root.
    await symlink(join(base, "outside"), join(root, "work", "swapped"));
    // A symlink at the end of a path, and one whose target stays in the root.
    await symlink(join(base, "outside", "x.csv"), join(root, "work", "leaf.csv"));
    await symlink(join(root, "work", "d", "x.csv"), join(root, "work", "inside.csv"));
    execFileSync("mkfifo", [join(root, "work", "pipe")]);
});

afterAll(async () => {
    await rm(base, { recursive: true, force: true });
});

const WHOLE = { from: "", limit: 1000 };

const readText = (rule: ConfinementRule, relative: string) =>
    openBelow(root, relative, "file", async ({ handle }) => (await handle.readFile()).toString("utf8"), rule).then((result) => result._unsafeUnwrap());

/** The rules that this platform can run: its own, and the check of the real path. */
const rules: ConfinementRule[] = [CONFINEMENT_RULE, ...(CONFINEMENT_RULE === "realpath" ? [] : (["realpath"] as const))];

for (const rule of rules) {
    describe(`the ${rule} rule`, () => {
        it("reads a plain file below the root, and gives its real path", async () => {
            expect(await readText(rule, "work/d/x.csv")).toEqual({ kind: "ok", value: "inside" });
            const real = (await openBelow(root, "work/d/x.csv", "file", ({ realPath }) => Promise.resolve(realPath), rule))._unsafeUnwrap();
            expect(real.kind === "ok" ? (await readFile(real.value)).toString("utf8") : undefined).toBe("inside");
        });

        it("refuses a directory that a script swapped for a symlink to outside the root, and reads no byte", async () => {
            expect(await readText(rule, "work/swapped/x.csv")).toEqual({ kind: "out_of_scope" });
            expect((await listBelow(root, "work/swapped", WHOLE, rule))._unsafeUnwrap()).toEqual({ kind: "out_of_scope" });
        });

        it("lists the entries in the order of their names, whatever the order of the disk", async () => {
            const names = ["B.csv", "a.csv", "c", "d.csv", "e10.csv", "e9.csv", "z.csv", "é.csv"];
            const folder = join("work", `order-${rule}`);
            await mkdir(join(root, folder, "c"), { recursive: true });
            for (const name of ["z.csv", "é.csv", "a.csv", "e9.csv", "d.csv", "B.csv", "e10.csv"]) await writeFile(join(root, folder, name), "x");

            const listed = (await listBelow(root, folder, WHOLE, rule))._unsafeUnwrap();

            expect(listed.kind === "ok" ? listed.value.entries.map((entry) => entry.name) : listed.kind).toEqual(names);
        });

        it("refuses a symlink at the end of the path", async () => {
            expect(await readText(rule, "work/leaf.csv")).toEqual({ kind: "out_of_scope" });
        });

        it("refuses a link into the records of the harness, and reads the records by their own path", async () => {
            await mkdir(join(root, ".sandbox"), { recursive: true });
            await writeFile(join(root, ".sandbox", "record.json"), "private");
            await rm(join(root, "work", "records"), { force: true });
            await symlink(join(root, ".sandbox"), join(root, "work", "records"));

            expect(await readText(rule, "work/records/record.json")).toEqual({ kind: "out_of_scope" });
            expect((await listBelow(root, "work/records", WHOLE, rule))._unsafeUnwrap()).toEqual({ kind: "out_of_scope" });
            expect((await writeBelow(root, "work/records/record.json", "changed", rule))._unsafeUnwrap()).toEqual({ kind: "out_of_scope" });
            expect(await readText(rule, ".sandbox/record.json")).toEqual({ kind: "ok", value: "private" });
        });

        it("refuses a relative path that escapes the root, before any open", async () => {
            expect(await readText(rule, "../outside/x.csv")).toEqual({ kind: "out_of_scope" });
            expect(await readText(rule, "/etc/hosts")).toEqual({ kind: "out_of_scope" });
            expect(await readText(rule, "work//d/x.csv")).toEqual({ kind: "out_of_scope" });
        });

        it("writes a new file and replaces a longer one below the root, and changes no file through a link", async () => {
            const write = async (relative: string, data: string) => (await writeBelow(root, relative, data, rule))._unsafeUnwrap();
            expect(await write("work/d/new.txt", "a longer text")).toEqual({ kind: "ok", value: undefined });
            expect(await write("work/d/new.txt", "short")).toEqual({ kind: "ok", value: undefined });
            expect(await readFile(join(root, "work", "d", "new.txt"), "utf8")).toBe("short");
            await rm(join(root, "work", "d", "new.txt"));

            for (const relative of ["work/swapped/x.csv", "work/swapped/new.txt", "work/leaf.csv", "../outside/x.csv"]) {
                expect(await write(relative, "changed")).toEqual({ kind: "out_of_scope" });
            }
            expect(await readFile(join(base, "outside", "x.csv"), "utf8")).toBe("secret");
            expect(await readdir(join(base, "outside"))).toEqual(["x.csv"]);
        });

        it("gives not_found for a named pipe, and the open does not wait", async () => {
            expect(await readText(rule, "work/pipe")).toEqual({ kind: "not_found" });
        });

        it("gives not_found for an absent path and for a file asked as a directory", async () => {
            expect(await readText(rule, "work/absent.csv")).toEqual({ kind: "not_found" });
            expect((await listBelow(root, "work/d/x.csv", WHOLE, rule))._unsafeUnwrap()).toEqual({ kind: "not_found" });
            expect(await readText(rule, "work/d")).toEqual({ kind: "not_found" });
        });

        it("lists a directory below the root with the type and the size of each entry", async () => {
            const listed = (await listBelow(root, "work/d", WHOLE, rule))._unsafeUnwrap();
            expect(listed).toMatchObject({ kind: "ok", value: { entries: [{ name: "x.csv", type: "file", size: 6 }], next: null } });
        });

        it("lists a directory in parts that start from a name, also from a name that is gone", async () => {
            const folder = join("work", `parts-${rule}`);
            await mkdir(join(root, folder), { recursive: true });
            for (const name of ["a", "b", "c", "d"]) await writeFile(join(root, folder, name), "x");
            const part = async (from: string) => {
                const listed = (await listBelow(root, folder, { from, limit: 2 }, rule))._unsafeUnwrap();
                return listed.kind === "ok" ? [listed.value.entries.map((entry) => entry.name), listed.value.next] : listed.kind;
            };

            expect(await part("")).toEqual([["a", "b"], "c"]);
            await rm(join(root, folder, "c"));
            expect(await part("c")).toEqual([["d"], null]);
        });

        it("gives an error, not a throw, when the callback throws, and closes the handle", async () => {
            const failed = await openBelow(root, "work/d/x.csv", "file", () => Promise.reject(new Error("the decode failed")), rule);
            expect(failed._unsafeUnwrapErr()).toMatchObject({ type: "read_failed", op: "confined.use" });
        });
    });
}

describe.if(CONFINEMENT_RULE === "darwin")("the darwin rule refuses each symlink on the path", () => {
    it("refuses an in-tree symlink at the end of a path", async () => {
        expect(await readText("darwin", "work/inside.csv")).toEqual({ kind: "out_of_scope" });
    });
});

describe.if(CONFINEMENT_RULE === "linux")("the linux rule proves the real path of the descriptor", () => {
    it("reads through an in-tree directory symlink, because its real path stays in the root", async () => {
        await symlink(join(root, "work", "d"), join(root, "work", "alias"));
        expect(await readText("linux", "work/alias/x.csv")).toEqual({ kind: "ok", value: "inside" });
        const listed = (await listBelow(root, "work/alias", { from: "", limit: 10 }, "linux"))._unsafeUnwrap();
        expect(listed.kind === "ok" ? listed.value.entries.map((entry) => entry.name) : listed.kind).toEqual(["x.csv"]);
        expect((await listBelow(root, "work/swapped", { from: "", limit: 10 }, "linux"))._unsafeUnwrap()).toEqual({ kind: "out_of_scope" });
    });
});

describe("the win32 rule proves the final path of the descriptor", () => {
    const readWith = (relative: string, finalPath: string | undefined) =>
        openBelow(
            root,
            relative,
            "file",
            async ({ handle }) => (await handle.readFile()).toString("utf8"),
            "win32",
            () => Promise.resolve(finalPath),
        ).then((result) => result._unsafeUnwrap());

    it("refuses a descriptor whose final path is outside the root, as after a junction swapped in after the check", async () => {
        expect(await readWith("work/d/x.csv", join(base, "outside", "x.csv"))).toEqual({ kind: "out_of_scope" });
    });

    it("reads a descriptor whose final path is inside the root", async () => {
        expect(await readWith("work/d/x.csv", join(await realpath(root), "work", "d", "x.csv"))).toEqual({ kind: "ok", value: "inside" });
    });

    it("changes no byte of a file whose final path is outside the root", async () => {
        const written = await writeBelow(root, "work/d/x.csv", "changed", "win32", () => Promise.resolve(join(base, "outside", "x.csv")));
        expect(written._unsafeUnwrap()).toEqual({ kind: "out_of_scope" });
        expect(await readFile(join(root, "work", "d", "x.csv"), "utf8")).toBe("inside");
    });

    it("keeps the check before the open when the process cannot prove a descriptor", async () => {
        expect(await readWith("work/d/x.csv", undefined)).toEqual({ kind: "ok", value: "inside" });
        expect(await readWith("work/swapped/x.csv", undefined)).toEqual({ kind: "out_of_scope" });
    });

    it("refuses a directory listing when the second open proves a path outside the root", async () => {
        const inside = join(await realpath(root), "work", "d");
        const outside = join(base, "outside");
        let calls = 0;
        const listed = await listBelow(root, "work/d", WHOLE, "win32", () => {
            calls += 1;
            return Promise.resolve(calls === 1 ? inside : outside);
        });
        expect(calls).toBe(2);
        expect(listed._unsafeUnwrap()).toEqual({ kind: "out_of_scope" });
    });
});

describe("the final path of a win32 handle", () => {
    it("drops the prefix of the long form, and gives a share in its UNC form", () => {
        expect(fromFinalPathName("\\\\?\\C:\\Users\\a\\x.csv")).toBe("C:\\Users\\a\\x.csv");
        expect(fromFinalPathName("\\\\?\\UNC\\server\\share\\x.csv")).toBe("\\\\server\\share\\x.csv");
    });
});

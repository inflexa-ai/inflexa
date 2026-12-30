import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmod, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { errAsync, ResultAsync } from "neverthrow";

import { openBelow } from "../confined-open.js";
import { createFileLooks } from "../file-looks.js";

const FOLDER = "runs/r/s";
let base: string;
let root: string;

beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "looks-"));
    root = join(base, "root");
    await mkdir(join(root, FOLDER, "out"), { recursive: true });
    await writeFile(join(root, FOLDER, "out/x.csv"), "one");
});

afterEach(async () => {
    await rm(base, { recursive: true, force: true });
});

const own = (path: string): string => `${FOLDER}/${path}`;

describe("the looks at the files of a step", () => {
    it("gives one version for a file that nobody changed, and another one after each change", async () => {
        const look = async () => (await createFileLooks({ root, folder: FOLDER })([own("out/x.csv")]))[own("out/x.csv")];
        const first = await look();

        expect(first).toStartWith("file:");
        expect(await look()).toBe(first);
        await writeFile(join(root, own("out/x.csv")), "two");
        const second = await look();
        await chmod(join(root, own("out/x.csv")), 0o700);
        expect(new Set([first, second, await look()]).size).toBe(3);
    });

    it("says what is at each path, and it looks at no path outside the folder", async () => {
        await writeFile(join(root, "runs/r/other.csv"), "other");

        const { [own("out/x.csv")]: file, ...others } = await createFileLooks({ root, folder: FOLDER })([
            own("out/x.csv"),
            own("gone/y.csv"),
            own("out/x.csv/z"),
            "runs/r/other.csv",
            "/etc/hosts",
        ]);

        expect(file).toStartWith("file:");
        expect(others).toEqual({
            [FOLDER]: "folder",
            [own("out")]: "folder",
            [own("gone")]: "gone",
            [own("gone/y.csv")]: "gone",
            [own("out/x.csv/z")]: "gone",
        });
    });

    it("gives the file of a folder that took the place of another one", async () => {
        const lookAtFiles = createFileLooks({ root, folder: FOLDER });
        const before = await lookAtFiles([own("out/x.csv")]);
        await mkdir(join(root, own("new")));
        await writeFile(join(root, own("new/x.csv")), "one");
        await rename(join(root, own("out")), join(root, own("old")));
        await rename(join(root, own("new")), join(root, own("out")));

        expect((await lookAtFiles([own("out/x.csv")]))[own("out/x.csv")]).not.toBe(before[own("out/x.csv")]);
    });

    it("gives no look at a link and at no file behind one (scenario: A link to a file outside)", async () => {
        await writeFile(join(base, "secret"), "secret");
        await symlink(join(base, "secret"), join(root, own("leaf")));
        await symlink(join(root, own("out")), join(root, own("folder")));

        expect(await createFileLooks({ root, folder: FOLDER })([own("leaf"), own("folder/x.csv")])).toEqual({ [FOLDER]: "folder" });
    });

    it.each<[string, () => ReturnType<typeof openBelow<never>>]>([
        ["an open that the disk refuses", () => errAsync({ type: "read_failed", op: "test", path: "x", cause: new Error("EIO") })],
        ["a close that fails", () => new ResultAsync(Promise.reject(new Error("ESTALE")))],
    ])("gives no look at a file with %s, and each other look stays", async (_name, failed) => {
        await writeFile(join(root, own("out/y.csv")), "two");
        const open: typeof openBelow = (...args) => (args[1] === own("out/x.csv") ? failed() : openBelow(...args));

        const looks = await createFileLooks({ root, folder: FOLDER, open })([own("out/x.csv"), own("out/y.csv")]);

        expect(Object.keys(looks).sort()).toEqual([FOLDER, own("out"), own("out/y.csv")]);
    });

    it("opens each folder of a path before the path, because a network disk keeps the name of a moved folder", async () => {
        const opened: string[] = [];
        const open: typeof openBelow = (...args) => {
            opened.push(args[1]);
            return openBelow(...args);
        };

        await createFileLooks({ root, folder: FOLDER, open })([own("out/x.csv")]);

        expect(opened).toEqual([FOLDER, own("out"), own("out/x.csv")]);
    });

    it("ends at its limit with the looks that it has, and starts no more opens (scenario: A disk that does not answer)", async () => {
        const opened: string[] = [];
        const answer = Promise.withResolvers<undefined>();
        const open: typeof openBelow = (...args) => {
            opened.push(args[1]);
            if (args[1] !== own("out")) return openBelow(...args);
            return new ResultAsync(answer.promise.then(() => openBelow(...args)));
        };

        const looks = await createFileLooks({ root, folder: FOLDER, open, limitMs: 50 })([own("out/x.csv")]);
        answer.resolve(undefined);
        await Bun.sleep(20);

        expect(looks).toEqual({ [FOLDER]: "folder" });
        expect(opened).toEqual([FOLDER, own("out")]);
    });

    it("a path below too many folders gets no look, and it does not stop the process (scenario: A path below too many folders)", async () => {
        const opened: string[] = [];
        const open: typeof openBelow = (...args) => {
            opened.push(args[1]);
            return openBelow(...args);
        };
        const deep = (folders: number): string => own(`${"a/".repeat(folders)}x.csv`);
        const used = process.cpuUsage();

        const looks = await createFileLooks({ root, folder: FOLDER, open })([deep(32_000), deep(100), deep(99), own("out/x.csv")]);

        const { user, system } = process.cpuUsage(used);
        expect(looks[deep(99)]).toBe("gone");
        expect([deep(100), deep(32_000)].filter((path) => path in looks)).toEqual([]);
        expect(Math.max(...opened.map((path) => path.length))).toBeLessThan(300);
        expect((user + system) / 1000).toBeLessThan(1_000);
    });

    it("a list that is too long keeps the looks of its start, and it does not fill the memory (scenario: A list of too many paths)", async () => {
        const forged = Array.from({ length: 4_000 }, (_, index) => own(`${String(index)}/${"folder-with-a-name/".repeat(98)}x.csv`));
        const used = process.cpuUsage();

        const looks = await createFileLooks({ root, folder: FOLDER })(forged);

        const { user, system } = process.cpuUsage(used);
        expect([looks[forged[0] ?? ""], looks[forged[3_999] ?? ""]]).toEqual(["gone", undefined]);
        expect(JSON.stringify(looks).length).toBeLessThan(24 * 1024 * 1024);
        expect((user + system) / 1000).toBeLessThan(3_000);

        const usual = Array.from({ length: 20_000 }, (_, index) => own(`output/${"d".repeat(60)}/${String(index)}.csv`));
        expect(Object.keys(await createFileLooks({ root, folder: FOLDER })(usual))).toHaveLength(20_003);
    });
});

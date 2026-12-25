import { describe, expect, test } from "bun:test";

import { type Bytes, type FilePlace, fileOf, type FileRead, type NamedFile, placeOf, type Received, sourceOf, type WrittenFile } from "../file-name.js";

const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const R = "11111111-0000-4000-8000-000000000001";
const output = `runs/${R}/qc/output/x.csv`;
const sha = (byte: string): `sha256:${string}` => `sha256:${byte.repeat(32)}`;

const sibling = (analysisId: string, folder: string, indexRootId = "root-1") => ({
    analysisId,
    name: "other",
    output: { indexRootId, folder },
    outputsProtected: false,
});
const noOutputs = { output: null, siblings: [] };

describe("the place of a path", () => {
    test("one output has one name in its own tree, in the tree of a sibling, and in the output folder of its maker", () => {
        const view = { output: null, siblings: [sibling(A, "projects/a")] };
        const place = { analysisId: A, path: output };

        expect(placeOf(output, A, noOutputs)).toEqual(place);
        expect(placeOf(`/${A}/${output}`, A, noOutputs)).toEqual(place);
        expect(placeOf(`/${A}/${output}`, B, view)).toEqual(place);
        expect(placeOf(`/project/root-1/projects/a/${output}`, B, view)).toEqual(place);
        expect(placeOf(`/project/root-1/projects/a/${output}`, A, { output: { indexRootId: "root-1", folder: "projects/a" }, siblings: [] })).toEqual(place);
    });

    test.each([
        ["the session of a report", "report-sessions/t-1/tables/x.csv"],
        ["the session of a chat", "conversation-sessions/t-1/x.csv"],
        ["the root of a run", `runs/${R}/synthesis.json`],
    ])("an output folder at the root of a source folder: a file of %s goes back to its maker", (_name, path) => {
        expect(placeOf(`/project/root-1/${path}`, B, { output: null, siblings: [sibling(A, "")] })).toEqual({ analysisId: A, path });
    });

    test.each([
        ["a report of a person", "reports/x.docx"],
        ["a folder `runs` of a person", "runs/monday/x.csv"],
        ["a file with the name of a run", `runs/${R}`],
        ["a file beside the outputs", "notes.md"],
        ["a folder `report-sessions` of a person", "report-sessions/budget.csv"],
        ["a folder `conversation-sessions` of a person", "conversation-sessions/notes.txt"],
        ["a folder whose name is no id of a session", "report-sessions/my files/x.csv"],
    ])("an output folder at the root of a source folder: %s stays in the project", (_name, path) => {
        expect(placeOf(`/project/root-1/${path}`, B, { output: null, siblings: [sibling(A, "")] })).toEqual({ path: `/project/root-1/${path}` });
    });

    test("the inner one of two output folders wins, in each order of the view", () => {
        const [outer, inner] = [sibling(A, "work"), sibling(B, "work/inner")];
        for (const siblings of [
            [outer, inner],
            [inner, outer],
        ]) {
            expect(placeOf(`/project/root-1/work/inner/${output}`, "c", { output: null, siblings })).toEqual({ analysisId: B, path: output });
            expect(placeOf(`/project/root-1/work/${output}`, "c", { output: null, siblings })).toEqual({ analysisId: A, path: output });
        }
    });

    test.each([
        ["a folder that starts with the same letters", [sibling(A, "work")], `/project/root-1/work-2/${output}`],
        ["an output folder of another source folder", [sibling(A, "work", "root-2")], `/project/root-1/work/${output}`],
        ["two analyses with one output folder", [sibling(A, "work"), sibling(B, "work")], `/project/root-1/work/${output}`],
    ])("%s gives no maker", (_name, siblings, path) => {
        expect(placeOf(path, "c", { output: null, siblings })).toEqual({ path });
    });

    test("each spelling of a path gives one place", () => {
        for (const path of [`./${output}`, `/${A}//${output}`, `/${A}/./${output}`, `runs/${R}/qc/scripts/../output/x.csv`]) {
            expect(placeOf(path, A, noOutputs)).toEqual({ analysisId: A, path: output });
        }
        for (const path of [`//${A}/${output}`, `/./${A}/${output}`, `/project/../${A}/${output}`, `../${A}/${output}`]) {
            expect(placeOf(path, B, noOutputs)).toEqual({ analysisId: A, path: output });
        }
        for (const path of ["/project/root-1/a/../x.csv", "/project//root-1/x.csv", "//project/root-1/x.csv", "/project/root-1/x.csv/"]) {
            expect(placeOf(path, A, noOutputs)).toEqual({ path: "/project/root-1/x.csv" });
        }
        expect(placeOf(`/project/root-1/a/../w/${output}`, B, { output: null, siblings: [sibling(A, "w")] })).toEqual({ analysisId: A, path: output });
    });

    test.each(["/usr/lib/x.py", "/project", "/tmp/x", "../x", `/${A}`, `/${A}/../x`, "/project/root-1", "/project/root-1/../x"])("%s has no place", (path) => {
        expect(placeOf(path, A, noOutputs)).toBeNull();
    });
});

const own = { analysisId: A, path: output };
const chat = { analysisId: A, path: "conversation-sessions/t-1/x.csv" };
const imported = { analysisId: A, path: "imports/x.csv" };
const project: FilePlace = { path: "/project/root-1/counts.csv" };

type Item = Extract<Bytes, { kind: "read" }>["item"];
type Read = { readonly version: string | null; readonly size: number | null; readonly item: Item; readonly reader?: string } & Omit<Received, "version">;
const itemOf = (place: FilePlace, hash: string | null, sizeBytes: number): Item => ({ path: place.path, item: place.path, hash, sizeBytes });
const write = (place: typeof own, hash: `sha256:${string}`, isLast: boolean): WrittenFile => fileOf(place, { kind: "written", hash, size: 9, isLast });
const read = (place: FilePlace, { item, size, reader = "r", ...received }: Read): FileRead => fileOf(place, { kind: "read", item, size, received, reader });

describe("the name of a file", () => {
    test("an output of a step has no version, for its maker and for a reader with and without its item", () => {
        const identity = { analysisId: A, runId: R };
        const facts = { read: { version: "version:7" } } as const;

        expect(write(own, sha("0a"), true)).toEqual({ path: output, hash: sha("0a"), size: 9, identity });
        expect(read(own, { version: "7", size: 10, item: itemOf(own, sha("0a"), 10) })).toEqual({ path: output, hash: sha("0a"), identity, ...facts });
        expect(read(own, { version: "7", size: 10, item: "none" })).toEqual({ path: output, identity, ...facts });
        // A host that gives no size leaves nothing to compare.
        expect(read(own, { version: "7", size: null, item: itemOf(own, sha("0a"), 10) })).toEqual({ path: output, hash: sha("0a"), identity, ...facts });
        // The item of a synthesis has no hash.
        expect(read(own, { version: "7", size: 10, item: itemOf(own, null, 10) })).toEqual({ path: output, identity, ...facts });
        expect(read(own, { version: null, size: 10, item: "none" })).toEqual({ path: output, identity, read: {} });
    });

    test.each([
        ["A, B, and A again", ["0a", "0b", "0a"], "0a", 2],
        ["A, B, and C", ["0a", "0b", "0c"], "0c", 3],
        ["A, B, and C, and then the step removed the file", ["0a", "0b", "0c"], undefined, 3],
    ])("the step wrote %s: each content has one name, and only the last bytes have the one of the output", (_name, written, last, names) => {
        const files = written.map((byte) => write(own, sha(byte), byte === last));

        expect(new Set(files.map(({ identity }) => JSON.stringify(identity))).size).toBe(names);
        expect(files.map(({ identity }) => identity)).toEqual(
            written.map((byte) => ({ analysisId: A, runId: R, version: byte === last ? undefined : sha(byte) })),
        );
    });

    test.each([true, false])("a read of its own step has the name of the write that made the bytes. The last bytes: %s", (isLast) => {
        const { size: _size, ...file } = write(own, sha("0a"), isLast);
        const seen = fileOf(own, { kind: "own", hash: sha("0a"), isLast, received: { version: "7" } });
        expect(seen).toEqual({ ...file, read: { version: "version:7" } });
    });

    test("a read of a file of a step that did not end has the version of the read, and not the name of the last bytes", () => {
        const before = read(own, { version: "7", size: 9, item: "not-ended" });
        expect(before).toEqual({ path: output, identity: { analysisId: A, version: "version:7" }, read: { version: "version:7" } });
        expect(before.identity).not.toEqual(write(own, sha("0b"), true).identity);

        const unknown = read(own, { version: null, size: 9, item: "not-ended" });
        expect(unknown).toMatchObject({ identity: { version: "unknown:r" }, read: { unidentified: "no-version" } });
    });

    test("a member of a dataset has the name of its maker, and not the hash or the size of its folder", () => {
        const member = { analysisId: A, path: `runs/${R}/qc/output/x.zarr/0/0` };
        const item = { path: member.path, item: `runs/${R}/qc/output/x.zarr`, hash: sha("0f"), sizeBytes: 4096 };

        const seen = read(member, { version: "7", size: 10, item });
        expect(seen.identity).toEqual(write(member, sha("0a"), true).identity);
        expect(seen.hash).toBeUndefined();
    });

    test("a file that a chat wrote has its hash, for its maker and for a reader", () => {
        const identity = { analysisId: A, version: sha("0c") };

        expect(write(chat, sha("0c"), true).identity).toEqual(identity);
        expect(write(chat, sha("0c"), false).identity).toEqual(identity);
        expect(read(chat, { version: "7", size: 10, item: itemOf(chat, sha("0c"), 10) })).toMatchObject({ hash: sha("0c"), identity });
    });

    test.each(["md5:0a", "sha256:0a", sha("0A"), null])("an item with the hash %s names no bytes, thus the version of the read does", (hash) => {
        const seen = read(chat, { version: "7", size: 10, item: itemOf(chat, hash, 10) });
        expect(seen).toEqual({ path: chat.path, identity: { analysisId: A, version: "version:7" }, read: { version: "version:7" } });
    });

    test.each([
        ["an output", own],
        ["a file of a chat", chat],
    ])("%s with another size than its item has the version of the read, and no hash and no run of the maker", (_name, place) => {
        const seen = read(place, { version: "8", size: 12, item: itemOf(place, sha("0a"), 10) });
        expect(seen).toEqual({ path: place.path, identity: { analysisId: A, version: "version:8" }, read: { version: "version:8" } });
    });

    test("an output with the size of its item and another version keeps its name, and the reads hold the two versions", () => {
        const reads = ["7", "8"].map((version) => read(own, { version, size: 10, item: itemOf(own, sha("0a"), 10) }));

        expect(reads.map(({ identity }) => identity)).toEqual([
            { analysisId: A, runId: R },
            { analysisId: A, runId: R },
        ]);
        expect(reads.map((seen) => seen.read.version)).toEqual(["version:7", "version:8"]);
    });

    test("a file of the project, and a file below `imports/` with no item, have the version of the host", () => {
        expect(read(project, { version: "7", size: 10, item: "none" }).identity).toEqual({ version: "version:7" });
        expect(read(imported, { version: "7", size: null, item: "none" }).identity).toEqual({ analysisId: A, version: "version:7" });
    });

    test("a downloaded file has the name of a later read of it", () => {
        const source = { kind: "url", url: "https://example.org/counts.csv" } as const;
        const file = fileOf(project, { kind: "downloaded", version: "7", size: 10, source });

        expect(file).toEqual({ path: project.path, identity: { version: "version:7" }, size: 10, source });
        expect(read(project, { version: "7", size: 10, item: "none", download: source })).toMatchObject({ identity: file.identity, download: source });
    });

    test("a read keeps the ranges and the digest of the reader", () => {
        const ranges = { unit: "bytes", spans: [[0, 9]] } as const;
        const seen = read(project, { version: "7", size: 10, item: "none", ranges, digest: sha("0d") });
        expect(seen.read).toEqual({ version: "version:7", ranges, digest: sha("0d") });
    });

    test("no value that changes a name has a default", () => {
        const received = { version: null };
        // The typecheck does this test: when one of the values becomes optional, its line has no error, and the directive is one.
        const incomplete: Bytes[] = [
            // @ts-expect-error -- `isLast` is absent
            { kind: "written", hash: sha("0a"), size: 9 },
            // @ts-expect-error -- `isLast` is absent
            { kind: "own", hash: sha("0a"), received },
            // @ts-expect-error -- `item` is absent
            { kind: "read", size: 9, received, reader: "r" },
            // @ts-expect-error -- `size` is absent
            { kind: "read", item: "none", received, reader: "r" },
            // @ts-expect-error -- `version` is absent
            { kind: "read", item: "none", size: 9, received: {}, reader: "r" },
            // @ts-expect-error -- `reader` is absent
            { kind: "read", item: "none", size: 9, received },
            // @ts-expect-error -- `reader` is absent
            { kind: "unidentified", reason: "version-changed", received },
            // @ts-expect-error -- `reason` is absent
            { kind: "unidentified", received, reader: "r" },
            // @ts-expect-error -- `null` does not say if the step ended
            { kind: "read", item: null, size: 9, received, reader: "r" },
            // @ts-expect-error -- a hash of another form
            { kind: "written", hash: "md5:0a", size: 9, isLast: true },
            // @ts-expect-error -- a reason of an identified read
            { kind: "own", hash: sha("0a"), isLast: true, received, reason: "version-changed" },
        ];
        expect(incomplete).toHaveLength(11);
        // @ts-expect-error -- no step makes a file of the project
        expect(fileOf(project, { kind: "own", hash: sha("0a"), isLast: true, received }).identity.analysisId).toBeUndefined();
    });
});

describe("a read that nobody can identify", () => {
    test("a read with no version has the reason, and two readers give two files", () => {
        const reads = ["r1/s1", "r1/s2"].map((reader) => read(project, { version: null, size: 10, item: "none", reader }));

        expect(reads.map(({ identity }) => identity.version)).toEqual(["unknown:r1/s1", "unknown:r1/s2"]);
        expect(reads.map((seen) => seen.read)).toEqual([{ unidentified: "no-version" }, { unidentified: "no-version" }]);
    });

    test.each([
        ["a file of its own step", own],
        ["a file of the project", project],
    ])("%s has the reason of the caller and the version of the host, and no hash and no run", (_name, place) => {
        const seen = fileOf(place, { kind: "unidentified", reason: "version-changed", received: { version: "7" }, reader: "r1/s1" });
        expect(seen).toEqual({
            path: place.path,
            identity: { analysisId: place.analysisId, version: "unknown:r1/s1" },
            read: { version: "version:7", unidentified: "version-changed" },
        });
    });

    test("an output with another size and no version has a reason, and not the name of its maker", () => {
        const seen = read(own, { version: null, size: 12, item: itemOf(own, sha("0a"), 10), reader: "r1/s1" });
        expect(seen).toMatchObject({ identity: { version: "unknown:r1/s1" }, read: { unidentified: "no-version" } });
    });
});

describe("the source of a file", () => {
    const seen: Read = { version: "7", size: 12, item: "none" };
    test.each<[string, NamedFile, ReturnType<typeof sourceOf>]>([
        ["a file of the project", read(project, seen), "project"],
        ["a file of the project with no version", read(project, { ...seen, version: null }), "project"],
        ["an output", read(own, seen), "artifact"],
        ["an output with another size", read(own, { ...seen, item: itemOf(own, sha("0a"), 10) }), "artifact"],
        ["a file of a chat", write(chat, sha("0a"), true), "artifact"],
        ["a file that a chat wrote beside its folder", write({ analysisId: A, path: "notes.md" }, sha("0a"), true), "artifact"],
        ["another file of an analysis", read(imported, seen), "input"],
    ])("%s", (_name, file, source) => {
        expect(sourceOf(file)).toBe(source);
    });
});

/** Each content that a path can hold, and each kind of knowledge that the harness has of it. */
test("one name has one content and one run", () => {
    const contents = [
        { hash: sha("0a"), size: 10, version: "1" },
        { hash: sha("0b"), size: 11, version: "2" },
        { hash: sha("0c"), size: 12, version: "3" },
    ];
    // The item of the harness is the one of the last bytes of the step. After a removal, no bytes are the last ones.
    const met = [sha("0a"), undefined].map((last) =>
        [own, { ...own, analysisId: B }, chat, project, imported].flatMap((place: FilePlace) =>
            contents.flatMap(({ hash, size, version }): { file: NamedFile; content: string }[] => {
                const { analysisId } = place;
                const bytes = { hash, isLast: hash === last };
                const item = analysisId === undefined || last === undefined ? "none" : itemOf(place, last, 10);
                // The step removed the file, thus a reader saw its bytes only before the end of the step.
                const seen = item === "none" && place.path.startsWith("runs/") ? "not-ended" : item;
                const files = [
                    read(place, { version, size, item: seen }),
                    read(place, { version, size, item: "not-ended" }),
                    fileOf(place, { kind: "unidentified", reason: "version-changed", received: { version }, reader: `r/${version}` }),
                    ...(analysisId === undefined
                        ? []
                        : [
                              fileOf({ ...place, analysisId }, { kind: "written", ...bytes, size }),
                              fileOf({ ...place, analysisId }, { kind: "own", ...bytes, received: { version } }),
                          ]),
                ];
                return files.map((file) => ({ file, content: hash }));
            }),
        ),
    );

    for (const files of met) {
        const facts = new Map<string, { contents: Set<string>; runs: Set<string | undefined> }>();
        for (const { file, content } of files) {
            const { analysisId, runId, version } = file.identity;
            const name = JSON.stringify([analysisId, file.path, version]);
            const held = facts.get(name) ?? { contents: new Set(), runs: new Set() };
            held.contents.add(content);
            held.runs.add(runId);
            if (file.hash !== undefined) expect(file.hash).toBe(content);
            facts.set(name, held);
        }
        expect(facts.size).toBeGreaterThan(5 * contents.length);
        for (const { contents: held, runs } of facts.values()) {
            expect(held.size).toBe(1);
            expect(runs.size).toBe(1);
        }
    }
});

/** The file-notes spec: which files a target holds, and which submissions are refused. */

import { describe, expect, it } from "bun:test";

import type { NoteTarget } from "../../contracts/file-notes.js";
import { FILE_KIND_IDS } from "../../contracts/file-notes.js";
import { detectSets } from "../../input-scan/detect-sets.js";
import { buildSetMenu } from "../../input-scan/menu.js";
import type { ScannedFile } from "../../input-scan/types.js";
import { presentAt, presentFind } from "../../lib/present.js";
import { NoteSchema, NotesSchema, renderFileKinds, MAX_NOTES } from "../../schemas/file-notes.js";
import { factsOf, notedTargetOf, noteFormOf, resolveTargets, type NotedTarget } from "../note-targets.js";

function file(path: string, format: string, extensions: string[] = []): ScannedFile {
    return { path, size: 100, extensions, format };
}

const SUBJECTS = ["S001", "S002", "S003", "S004", "S005", "S006"];

const FILES: ScannedFile[] = [
    ...SUBJECTS.flatMap((subject) =>
        ["somatic", "germline"].flatMap((origin) => [
            file(`calls/${subject}.${origin}.vcf`, "vcf", ["vcf"]),
            file(`calls/${subject}.${origin}.vcf.tbi`, "tabix-index", ["vcf", "tbi"]),
        ]),
    ),
    file("atlas.zarr/zarr.json", "zarr", ["json"]),
    file("atlas.zarr/c/0/0", "zarr"),
    file("meta/samplesheet.csv", "csv", ["csv"]),
    file("README.md", "markdown", ["md"]),
];

const detected = detectSets(FILES);
const menu = buildSetMenu(detected);
const calls = presentFind(menu.sets, (set) => set.pathTemplate.startsWith("calls/"));
const origin = presentFind(calls.slots, (slot) => slot.sampleValues.includes("somatic"));

const NOTE = { description: "What it holds.", kind: "variant-calls" } as const;

function noted(target: NoteTarget): NotedTarget {
    return { target, note: NOTE };
}

function byOrigin(name: string, values: string[]): NotedTarget {
    return noted({ kind: "group", name, members: [{ kind: "slot", setId: calls.id, slotId: origin.id, values }] });
}

function resolve(entries: NotedTarget[], final = false): ReturnType<typeof resolveTargets> {
    return resolveTargets(entries, detected, menu, { final, leftOut: new Set() });
}

function pathsOf(resolved: ReturnType<typeof resolveTargets>, id: string): string[] {
    return presentFind(resolved.targets, (target) => target.id === id).members.map((member) => member.file.path);
}

describe("A target is a file, a dataset, or a group", () => {
    it("a group of some values of a slot holds the files with these values", () => {
        const resolved = resolve([byOrigin("somatic calls", ["somatic"]), byOrigin("germline calls", ["germline"])]);

        expect(resolved.errors).toEqual([]);
        expect(pathsOf(resolved, "group/somatic-calls")).toEqual(SUBJECTS.map((subject) => `calls/${subject}.somatic.vcf`));
        expect(pathsOf(resolved, "group/germline-calls")).toEqual(SUBJECTS.map((subject) => `calls/${subject}.germline.vcf`));
    });

    it("names a group by template and slot position, which a later scan can find again", () => {
        const resolved = resolve([byOrigin("somatic calls", ["somatic"])]);

        expect(presentAt(resolved.targets, 0).target).toEqual({
            kind: "group",
            name: "somatic calls",
            members: [{ kind: "slot", template: calls.pathTemplate, slotIndex: calls.slots.indexOf(origin), values: ["somatic"] }],
        });
    });

    it("a dataset is a folder, and its note speaks for each file below it", () => {
        const resolved = resolve([noted({ kind: "dataset", path: "atlas.zarr/" })]);

        expect(resolved.errors).toEqual([]);
        expect(pathsOf(resolved, "dataset/atlas.zarr").sort()).toEqual(["atlas.zarr/c/0/0", "atlas.zarr/zarr.json"]);
    });

    it.each([
        ["a path", { kind: "file", path: "missing.csv" }, "missing.csv"],
        ["an index file, which is a part of its data file", { kind: "file", path: "calls/S001.somatic.vcf.tbi" }, "calls/S001.somatic.vcf.tbi"],
        ["a folder", { kind: "dataset", path: "nowhere" }, "nowhere/"],
        ["a set", { kind: "group", name: "g", members: [{ kind: "set", setId: "set-99" }] }, "set-99"],
        ["a slot", { kind: "group", name: "g", members: [{ kind: "slot", setId: calls.id, slotId: "no-slot", values: ["x"] }] }, "no-slot"],
        ["a value", { kind: "group", name: "g", members: [{ kind: "slot", setId: calls.id, slotId: origin.id, values: ["mosaic"] }] }, "mosaic"],
        ["a listed path", { kind: "group", name: "g", members: [{ kind: "paths", paths: ["README.md", "gone.md"] }] }, "gone.md"],
    ] satisfies [string, NoteTarget, string][])("names %s that the scan does not hold", (_what, target, named) => {
        const { errors } = resolve([noted(target)]);

        expect(errors).toHaveLength(1);
        expect(errors[0]).toContain(named);
    });
});

describe("A file has at most one group, and it can have its own note", () => {
    const whole = noted({ kind: "group", name: "all calls", members: [{ kind: "set", setId: calls.id }] });

    it("two groups that claim one file are a fault that names the file and both groups", () => {
        const { errors, contested } = resolve([whole, byOrigin("somatic calls", ["somatic"])]);

        expect(contested).toHaveLength(SUBJECTS.length);
        expect(errors).toHaveLength(SUBJECTS.length);
        expect(errors[0]).toContain("calls/S001.somatic.vcf");
        expect(errors[0]).toContain('"group/all-calls" and "group/somatic-calls"');
    });

    it("with no agent left to repair it, a contested file leaves both groups", () => {
        const resolved = resolve([whole, byOrigin("somatic calls", ["somatic"])], true);

        expect(resolved.targets.map((target) => target.id)).toEqual(["group/all-calls"]);
        expect(pathsOf(resolved, "group/all-calls")).toEqual(SUBJECTS.map((subject) => `calls/${subject}.germline.vcf`));
    });

    it("a submission that selects each file again and again gets one fault, before the selections are made", () => {
        const many = detectSets(Array.from({ length: 2000 }, (_, i) => file(`reads/S${String(i).padStart(4, "0")}.fastq`, "fastq")));
        const manyMenu = buildSetMenu(many);
        const [set] = manyMenu.sets;
        const everything = { kind: "set" as const, setId: set?.id ?? "" };
        const groups = Array.from({ length: 60 }, (_, i): NotedTarget => ({
            target: { kind: "group", name: `g${i}`, members: Array.from({ length: 12 }, () => everything) },
            note: null,
        }));
        let reads = 0;
        const counted = {
            ...many,
            sets: many.sets.map((one) => ({ ...one, members: new Proxy(one.members, { get: (target, key): unknown => (reads++, Reflect.get(target, key)) }) })),
        };
        const countedMenu = { ...manyMenu, sets: counted.sets.slice(0, manyMenu.sets.length) };

        const { errors } = resolveTargets(groups, counted, countedMenu, { final: false, leftOut: new Set() });

        expect(errors.filter((error) => error.includes("too many times"))).toHaveLength(1);
        expect(reads).toBeLessThan(2000 * 60);
    });

    it.each([
        ["group", (set: string): NoteTarget => ({ kind: "group", name: "last", members: Array.from({ length: 5 }, () => ({ kind: "set", setId: set })) })],
        [
            "slot",
            (set: string, slot: string, values: string[]): NoteTarget => ({
                kind: "group",
                name: "last",
                members: Array.from({ length: 5 }, () => ({ kind: "slot", setId: set, slotId: slot, values })),
            }),
        ],
    ])("the last target past the bound is a fault too: %s", (_kind, targetOf) => {
        const many = detectSets(Array.from({ length: 2000 }, (_, i) => file(`reads/S${String(i).padStart(4, "0")}.fastq`, "fastq")));
        const manyMenu = buildSetMenu(many);
        const set = presentAt(manyMenu.sets, 0);
        const slot = presentAt(set.slots, 0);
        const values = many.memberSlotValues.get(slot.id) ?? [];

        const { errors } = resolveTargets([noted(targetOf(set.id, slot.id, [...values]))], many, manyMenu, { final: false, leftOut: new Set() });

        expect(errors).toEqual(["the targets select the same files too many times. A file is in one group at most."]);
    });

    it("a file of the earlier rest is in no group, thus two groups that match it are no fault", () => {
        const left = "calls/S001.somatic.vcf";
        const somatic = byOrigin("somatic calls", ["somatic"]);
        const one = noted({ kind: "group", name: "one", members: [{ kind: "paths", paths: [left, "README.md"] }] });

        const { errors, contested, targets } = resolveTargets([somatic, one], detected, menu, { final: false, leftOut: new Set([left]) });

        expect(errors).toEqual([]);
        expect(contested).toEqual([]);
        expect(targets.flatMap((target) => target.members.map((member) => member.file.path))).not.toContain(left);
    });

    it.each([
        ["the group first", (group: NotedTarget, dataset: NotedTarget) => [group, dataset]],
        ["the dataset first", (group: NotedTarget, dataset: NotedTarget) => [dataset, group]],
    ])("takes a group and a dataset of one name, %s", (_order, ordered) => {
        const scan = detectSets([file("results/zarr.json", "zarr"), file("results/c/0", "zarr"), file("README.md", "markdown")]);
        const group = noted({ kind: "group", name: "Results", members: [{ kind: "paths", paths: ["README.md"] }] });
        const { targets, errors } = resolveTargets(ordered(group, noted({ kind: "dataset", path: "results" })), scan, buildSetMenu(scan), {
            final: false,
            leftOut: new Set(),
        });

        expect(errors).toEqual([]);
        expect(targets.map((target) => target.id).sort()).toEqual(["dataset/results", "group/results"]);
    });

    it("a member with its own note stays a member of its group", () => {
        const resolved = resolve([whole, noted({ kind: "file", path: "calls/S003.somatic.vcf" })]);

        expect(resolved.errors).toEqual([]);
        expect(pathsOf(resolved, "group/all-calls")).toHaveLength(12);
        expect(presentFind(resolved.targets, (target) => target.target.kind === "file").within).toBe("group/all-calls");
    });

    it("two notes on one file are a fault", () => {
        const twice = noted({ kind: "file", path: "README.md" });
        expect(resolve([twice, twice]).errors).toEqual(["file: two notes speak about README.md."]);
    });

    it("two groups of one name have their own ids", () => {
        const resolved = resolve([byOrigin("calls", ["somatic"]), byOrigin("calls", ["germline"])]);
        expect(resolved.targets.map((target) => target.id)).toEqual(["group/calls", "group/calls-2"]);
    });
});

describe("the facts of a target", () => {
    it("count a file and its index one time, and give the values of its slots inside the group only", () => {
        const [somatic] = resolve([byOrigin("somatic calls", ["somatic"])]).targets;
        const facts = factsOf(detected, menu, somatic ?? { pattern: "", members: [] });

        expect(facts).toMatchObject({ members: 6, files: 12, bytes: 1200, formats: [{ format: "vcf", count: 6 }], pattern: calls.pathTemplate });
        expect(facts.companions).toMatchObject({ expected: [".tbi"], completeMembers: 6, incompleteMembers: 0 });
        expect(facts.slots.map((slot) => slot.distinct).sort()).toEqual([1, 6]);
    });
});

describe("The note of a file has a title", () => {
    const words = { description: "The change of each gene.", kind: "figure" } as const;
    const FILE = { kind: "file", path: "figures/volcano.png" } as const;
    const DATASET = { kind: "dataset", path: "output/cells.zarr" } as const;
    const GROUP = { kind: "group", name: "volcano plots", members: [{ kind: "paths", paths: ["figures/volcano.png"] }] };

    it.each([FILE, DATASET])("moves the title of a $kind into its note, with no control character and no space around it", (target) => {
        const note = NoteSchema.parse({ target: { ...target, title: "\u0007 Volcano, basaloid\u202e vs SCC \u0007" }, ...words });

        const noted = notedTargetOf(note);
        expect(noted).toEqual({ target, note: { title: "Volcano, basaloid vs SCC", ...words } });
        expect(noteFormOf(noted)).toEqual(note);
    });

    it.each([
        ["no title", {}, "invalid_type"],
        ["a title of spaces only", { title: "   " }, "too_small"],
        ["a title of control characters and spaces only", { title: "\u0007 \u202e" }, "too_small"],
        ["a title of 61 characters", { title: "x".repeat(61) }, "too_big"],
    ])("refuses a file and a dataset with %s", (_what, title, code) => {
        for (const target of [FILE, DATASET]) {
            const parsed = NoteSchema.safeParse({ target: { ...target, ...title }, ...words });
            expect(parsed.error?.issues).toMatchObject([{ code, path: ["target", "title"] }]);
        }
    });

    it.each([FILE, DATASET])("takes a title of 1 and of 60 characters on a $kind, and does not count the space around it", (target) => {
        for (const title of ["x", ` ${"x".repeat(60)} `]) expect(NoteSchema.safeParse({ target: { ...target, title }, ...words }).success).toBe(true);
    });

    it("refuses a title on a group, because it has a name", () => {
        const parsed = NoteSchema.safeParse({ target: { ...GROUP, title: "Volcano plots" }, ...words });
        expect(parsed.error?.issues).toMatchObject([{ code: "unrecognized_keys", keys: ["title"] }]);
    });
});

describe("A note holds a description, a kind, and a warning only when one is needed", () => {
    const note = { target: { kind: "file", path: "README.md", title: "The study" }, description: "The study.", kind: "document" };

    it("takes a note with no warning", () => {
        expect(NoteSchema.safeParse(note).success).toBe(true);
    });

    it.each([
        ["a count", { ...note, count: 3 }, "count"],
        ["a pattern", { ...note, target: { ...note.target, pattern: "*.md" } }, "pattern"],
    ])("refuses a submission that states %s", (_what, submitted, key) => {
        const parsed = NoteSchema.safeParse(submitted);
        expect(parsed.error?.issues[0]).toMatchObject({ code: "unrecognized_keys", keys: [key] });
    });

    it("refuses a kind outside the list", () => {
        const parsed = NoteSchema.safeParse({ ...note, kind: "spreadsheet" });
        expect(parsed.error?.issues[0]).toMatchObject({ code: "invalid_value", path: ["kind"] });
    });

    it("refuses more notes than the bound", () => {
        const parsed = NotesSchema.safeParse(Array.from({ length: MAX_NOTES + 1 }, () => note));
        expect(parsed.error?.issues[0]).toMatchObject({ code: "too_big" });
    });

    it("the text for an agent names each kind that the validation takes, and no other", () => {
        const named = renderFileKinds()
            .split("\n")
            .map((line) => line.slice("- `".length, line.indexOf("`:")));
        expect(named).toEqual([...FILE_KIND_IDS]);
        for (const kind of named) expect(NoteSchema.safeParse({ ...note, kind }).success).toBe(true);
    });
});

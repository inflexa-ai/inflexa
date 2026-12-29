/** The index-root-data-profile spec, "A replay keeps each stored item that still resolves". */

import { describe, expect, it } from "bun:test";

import type { DataProfileResult } from "../../contracts/data-profile.js";
import { detectSets } from "../../input-scan/detect-sets.js";
import { buildSetMenu, type SetMenu } from "../../input-scan/menu.js";
import type { DetectedSets } from "../../input-scan/set-types.js";
import type { HeaderReadout, ScannedFile } from "../../input-scan/types.js";
import { parseJsonAs } from "../../lib/parse-json.js";
import { presentFind } from "../../lib/present.js";
import { noteFormOf, type NotedTarget } from "../../notes/note-targets.js";
import { OverviewSchema, ProfileSubmissionSchema } from "../../schemas/data-profile-schemas.js";
import { NoteSchema } from "../../schemas/file-notes.js";
import {
    absorb,
    followKeys,
    renderAbsorbDelta,
    renderLostGroups,
    replayProfile,
    replayReadoutTargets,
    type Absorbed,
    type ProfileReplay,
    type WaitingItems,
    type EarlierProfile,
    type WordsOnFile,
} from "../data-profile-absorb.js";
import { resolveProfile } from "../data-profile-resolve.js";
import { buildDataProfileResult, createSubmitProfileTool } from "../data-profile.js";
import { makeToolContext } from "../../tools/__fixtures__/tool-context.js";
import { createWorkspaceFilesystem } from "../../workspace/filesystem.js";
import { diskReads } from "../../workspace/__fixtures__/read-access.js";

function file(path: string, format = "csv"): ScannedFile {
    return { path, size: 10, extensions: [format], format };
}

const reads = (count: number): ScannedFile[] => Array.from({ length: count }, (_, i) => file(`reads/s${String(i + 1).padStart(2, "0")}_L1.fastq`, "fastq"));
const SHEET = file("meta/sheet.csv");
const README = file("README.md", "markdown");

type Tree = { readonly detected: DetectedSets; readonly menu: SetMenu };

const SHEET_HEADER = { path: "meta/sheet.csv", fields: { columns: "sample, arm" } };

function treeOf(files: ScannedFile[], header: HeaderReadout = SHEET_HEADER): Tree {
    const detected = detectSets(files);
    return { detected, menu: buildSetMenu(detected, { headers: new Map([[header.path, header]]) }) };
}

/** The keys of the described files, by path. */
const KEYS = new Map([
    ["reads/s02_L1.fastq", "k-s02"],
    ["meta/sheet.csv", "k-sheet"],
]);

/**
 * A stored profile of a tree: a group of the reads that shows the samples, a note on one read, a note on the sheet, whose
 * column shows the arms, and the README left out.
 */
function profileOf({ detected, menu }: Tree): DataProfileResult {
    const set = presentFind(menu.sets, (candidate) => candidate.pathTemplate.startsWith("reads/"));
    const sample = presentFind(set.slots, (slot) => slot.distinctValues > 1);
    const entries: NotedTarget[] = [
        { target: { kind: "group", name: "reads", members: [{ kind: "set", setId: set.id }] }, note: { description: "Reads of one sample.", kind: "reads" } },
        { target: { kind: "file", path: "reads/s02_L1.fastq" }, note: { title: "Repeat of sample 2", description: "The repeat of sample 2.", kind: "reads" } },
        {
            target: { kind: "file", path: "meta/sheet.csv" },
            note: { title: "Samples", description: "The samples.", kind: "sample-sheet", watchOut: "s03 has no arm." },
        },
    ];
    const overview = {
        summary: "Reads of a few samples.",
        organism: null,
        varies: [
            { name: "sample", seenIn: [{ kind: "name" as const, setId: set.id, slotId: sample.id }] },
            { name: "arm", seenIn: [{ kind: "column" as const, path: "meta/sheet.csv", column: "arm" }] },
        ],
    };
    const resolution = resolveProfile({ entries, overview }, { detected, menu, columns: new Map(), fileKeys: KEYS, final: true, leftOut: new Set() });
    return buildDataProfileResult(resolution, { count: 1, digest: "d" }, "2026-12-22T08:00:00.000Z");
}

const PRIOR = profileOf(treeOf([...reads(4), SHEET, README]));

type Before = {
    readonly prior?: DataProfileResult | null;
    readonly words?: readonly WordsOnFile[];
    readonly keys?: ReadonlyMap<string, string>;
    readonly groups?: EarlierProfile["groups"];
    readonly waiting?: WaitingItems;
};

function absorbTree({ detected, menu }: Tree, { prior = PRIOR, words = [], keys = KEYS, groups = [], waiting = null }: Before = {}): Absorbed {
    const result = prior === null ? null : followKeys(prior, keys);
    return absorb(replayProfile({ result, words, groups, waiting }, { detected, menu, columns: new Map(), fileKeys: keys }));
}

const absorbed = (files: ScannedFile[], before?: Before): Absorbed => absorbTree(treeOf(files), before);

function full(outcome: Absorbed): ProfileReplay {
    if (outcome.kind !== "full") throw new Error(`expected a full replay, got ${JSON.stringify(outcome)}`);
    return outcome.replay;
}

function partial(outcome: Absorbed): Extract<Absorbed, { kind: "partial" }> {
    if (outcome.kind !== "partial") throw new Error(`expected a partial replay, got ${JSON.stringify(outcome)}`);
    return outcome;
}

/** The words of each described item, by its id. */
const notesOf = ({ resolution }: ProfileReplay): Record<string, string> =>
    Object.fromEntries(resolution.items.flatMap(({ id, note }) => (note === null ? [] : [[id, note.description]])));
/** The files that show where the arms vary. */
const armsIn = ({ resolution }: ProfileReplay): string[] =>
    (resolution.overview?.varies ?? []).flatMap(({ seenIn }) => seenIn.flatMap((place) => (place.kind === "column" ? [place.path] : [])));

describe("a replay with no model", () => {
    it("template-matching files join their group, and the facts and the values are computed again", () => {
        const { resolution } = full(absorbed([...reads(9), SHEET, README]));

        expect(resolution.items[0]).toMatchObject({ id: "group/reads", facts: { members: 9 } });
        expect(resolution.overview?.varies[0]?.seenIn[0]?.values?.distinct).toBe(9);
    });

    it("a new member keeps the notes of its group and the note of each file", () => {
        const { resolution } = full(absorbed([...reads(9), SHEET, README]));

        expect(resolution.items.map((item) => item.note)).toEqual(PRIOR.items.map((item) => item.note));
    });

    it("a file that the earlier profile left out stays in the rest, also when the pattern of a group holds it", () => {
        const { detected, menu } = treeOf([...reads(4), SHEET, README]);
        const heldOut = "reads/s04_L1.fastq";
        const prior = {
            ...PRIOR,
            items: PRIOR.items.map((item) =>
                item.target.kind === "unclassified" ? { ...item, target: { ...item.target, paths: ["README.md", heldOut] } } : item,
            ),
        };

        const { resolution } = full(absorbTree({ detected, menu }, { prior }));

        expect(resolution.items.find((item) => item.target.kind === "unclassified")?.target).toEqual({ kind: "unclassified", paths: ["README.md", heldOut] });
        expect(resolution.items[0]?.facts.members).toBe(3);
    });

    it("a file that changed in place keeps its note and gives its new header", () => {
        const { detected, menu } = treeOf([...reads(4), SHEET, README], { path: "meta/sheet.csv", fields: { columns: "sample, arm, dose" } });
        const { resolution } = full(absorbTree({ detected, menu }));

        const sheet = resolution.items.find((item) => item.id === "meta/sheet.csv");
        expect(sheet?.note?.description).toBe("The samples.");
        expect(sheet?.facts.header?.fields).toEqual({ columns: "sample, arm, dose" });
        expect(replayReadoutTargets(detected, PRIOR).map((target) => target.path)).toContain("meta/sheet.csv");
    });

    it("the agent of new files gets its submission accepted without a note on a file that the earlier profile left out", async () => {
        const { detected, menu } = treeOf([...reads(4), SHEET, README, file("extra/notes.txt", "text")]);
        const { replay } = partial(absorbTree({ detected, menu }));
        const { ctx } = makeToolContext();
        const fs = createWorkspaceFilesystem(
            diskReads({
                resolveProjectView: () => Promise.reject(new Error("no read")),
                resolveWorkspaceRoot: () => Promise.reject(new Error("no read")),
            }),
        );
        const scan = { fs, session: ctx.session, detected, menu, fileKeys: KEYS };
        const notes = [
            ...replay.replayed.entries,
            { target: { kind: "file" as const, path: "extra/notes.txt" }, note: { title: "Notes", description: "The notes.", kind: "document" as const } },
        ];
        const submission = ProfileSubmissionSchema.parse({ notes: notes.map(noteFormOf), ...replay.replayed.overview });

        const submit = async (leftOut: ReadonlySet<string>) => (await createSubmitProfileTool({ ...scan, leftOut }).execute(submission, ctx))._unsafeUnwrap();

        expect(await submit(replay.leftOut)).toMatchObject({ status: "accepted" });
        expect(await submit(new Set())).toMatchObject({ status: "needs_repair" });
    });

    it("an unchanged tree gives the same record, and the same files stay in the rest", () => {
        const { resolution } = full(absorbed([...reads(4), SHEET, README]));

        expect(buildDataProfileResult(resolution, PRIOR.inputSignature, PRIOR.profiledAt)).toEqual(PRIOR);
        expect(resolution.unclaimed).toEqual([]);
    });

    it("a variation names the same slot when another set comes first in the fresh scan", () => {
        const larger = Array.from({ length: 40 }, (_, i) => file(`align/a${String(i + 1).padStart(2, "0")}_L1.bam`, "bam"));
        const fresh = treeOf([...larger, ...reads(4), SHEET, README]);
        expect(fresh.menu.sets[0]?.pathTemplate).toStartWith("align/");

        const { replay } = partial(absorbTree(fresh));

        expect(replay.resolution.overview?.varies[0]?.seenIn[0]).toEqual(PRIOR.overview?.varies[0]?.seenIn[0]);
    });

    it("novel files give the agent the stored notes in fresh ids, and only the new paths", () => {
        const outcome = partial(absorbed([...reads(4), SHEET, README, file("extra/notes.txt", "text")]));

        expect(outcome.delta).toEqual(["extra/notes.txt"]);
        const text = renderAbsorbDelta(outcome);
        expect(text).toContain("- extra/notes.txt");
        // The seed holds the earlier submission in the form that the tool takes.
        const lines = text.split("\n");
        const notes = lines.filter((line) => line.startsWith("{")).map((line) => parseJsonAs(line, NoteSchema));
        const overview = lines.flatMap((line) => (line.startsWith("overview: ") ? [parseJsonAs(line.slice("overview: ".length), OverviewSchema)] : []));
        expect(ProfileSubmissionSchema.parse({ notes, ...overview[0] }).notes).toHaveLength(3);
    });

    it("asks for the title of an earlier note on a file that has none", () => {
        const untitled = {
            ...PRIOR,
            items: PRIOR.items.map((item) => (item.note === null ? item : { ...item, note: { description: item.note.description, kind: item.note.kind } })),
        };
        const outcome = partial(absorbed([...reads(4), SHEET, README, file("extra/notes.txt", "text")], { prior: untitled }));

        const text = renderAbsorbDelta(outcome);

        expect(text).toContain('{"target":{"kind":"file","path":"meta/sheet.csv"},"description":"The samples."');
        expect(text).toContain("Add a title to an earlier note on a file or a dataset that has none.");
    });

    it("has nothing to replay for a first profile and for a profile of facts only", () => {
        expect(absorbed([SHEET], { prior: null })).toEqual({ kind: "none", lostGroups: [] });
        expect(absorbed([SHEET], { prior: { ...PRIOR, overview: null } })).toEqual({ kind: "none", lostGroups: [] });
    });
});

describe("an item that does not resolve goes alone", () => {
    it("scenario: One described file goes away", () => {
        const replay = full(absorbed([...reads(4), README]));

        expect(notesOf(replay)).toEqual({ "group/reads": "Reads of one sample.", "reads/s02_L1.fastq": "The repeat of sample 2." });
        expect(armsIn(replay)).toEqual([]);
        expect(replay.leftOut).toEqual(new Set(["README.md"]));
    });

    it("drops the note on a member that is gone, and its group covers the rest", () => {
        const replay = full(absorbed([...reads(5).filter((read) => !read.path.includes("s02")), SHEET, README]));
        expect(notesOf(replay)).toEqual({ "group/reads": "Reads of one sample.", "meta/sheet.csv": "The samples." });
    });

    it("scenario: The folder of a group gets a new name", () => {
        const moved = reads(4).map(({ path }) => file(path.replace("reads/", "2026/"), "fastq"));
        const keys = new Map([
            ["2026/s02_L1.fastq", "k-s02"],
            ["meta/sheet.csv", "k-sheet"],
        ]);

        const { replay, delta } = partial(absorbed([...moved, SHEET, README], { keys }));

        // The note on the one read follows its key, thus that read is not new.
        expect(notesOf(replay)).toEqual({ "2026/s02_L1.fastq": "The repeat of sample 2.", "meta/sheet.csv": "The samples." });
        expect(delta).toEqual(["2026/s01_L1.fastq", "2026/s03_L1.fastq", "2026/s04_L1.fastq"]);
        expect(renderLostGroups(replay.lostGroups)).toContain('{"name":"reads","description":"Reads of one sample.","kind":"reads"}');
    });

    it("gives the words of a lost group as a hint when nothing else resolves", () => {
        const only = { ...PRIOR, items: PRIOR.items.filter(({ id }) => id === "group/reads") };
        const outcome = absorbed([file("2026/s01_L1.fastq", "fastq")], { prior: only });
        expect(outcome).toMatchObject({ kind: "none", lostGroups: [{ name: "reads" }] });
    });
});

describe("the words of a drive that wait for a rewrite", () => {
    const TREE = [...reads(4), SHEET, README];

    it("ask the model for a new overview, also when each file has its words, and keep each other note", () => {
        const outcome = partial(absorbed(TREE, { waiting: new Set() }));

        expect(outcome.delta).toEqual([]);
        expect(outcome.replay.replayed.overview).toBeNull();
        expect(notesOf(outcome.replay)).toEqual(notesOf(full(absorbed(TREE))));
        const seed = renderAbsorbDelta(outcome);
        expect(seed).not.toContain(PRIOR.overview?.summary ?? "no summary");
        expect(seed).toContain("Write the summary, the organism, and what varies new");
        expect(seed).toContain("No file is new.");
    });

    it("leave out the note of a group that waits: its files are new, and no hint holds the old words", () => {
        const { replay, delta } = partial(absorbed(TREE, { waiting: new Set(["group/reads"]) }));

        expect(delta).toEqual(["reads/s01_L1.fastq", "reads/s03_L1.fastq", "reads/s04_L1.fastq"]);
        expect(notesOf(replay)).toEqual({ "reads/s02_L1.fastq": "The repeat of sample 2.", "meta/sheet.csv": "The samples." });
        expect(replay.lostGroups).toEqual([]);
    });

    it("leave out each group when any group can wait, also one that matches no file now", () => {
        const moved = reads(4).map(({ path }) => file(path.replace("reads/", "2026/"), "fastq"));
        for (const files of [TREE, [...moved, SHEET, README]]) {
            const { replay } = partial(absorbed(files, { waiting: "all" }));
            expect(JSON.stringify(replay.replayed.entries)).not.toContain("Reads of one sample.");
            expect(replay.lostGroups).toEqual([]);
        }
    });
});

describe("a described file is found by its key first", () => {
    const DESIGN = file("meta/design.csv");

    it("scenario: One described file gets a new name", () => {
        const keys = new Map([...KEYS].map(([path, key]) => [key === "k-sheet" ? DESIGN.path : path, key]));

        const replay = full(absorbed([...reads(4), DESIGN, README], { keys }));

        expect(notesOf(replay)[DESIGN.path]).toBe("The samples.");
        expect(armsIn(replay)).toEqual([DESIGN.path]);
    });

    it("scenario: Another file comes to an old path", () => {
        const keys = new Map([
            [SHEET.path, "k-new"],
            [DESIGN.path, "k-sheet"],
        ]);

        const { replay, delta } = partial(absorbed([...reads(4), SHEET, DESIGN, README], { keys }));

        expect(delta).toEqual([SHEET.path]);
        expect(notesOf(replay)).toMatchObject({ [DESIGN.path]: "The samples." });
        expect(armsIn(replay)).toEqual([DESIGN.path]);
    });

    it("gives no words of a file that is gone to another file at its path", () => {
        const { replay, delta } = partial(absorbed([...reads(4), SHEET, README], { keys: new Map([[SHEET.path, "k-new"]]) }));

        expect(delta).toEqual([SHEET.path]);
        expect(Object.keys(notesOf(replay))).toEqual(["group/reads", "reads/s02_L1.fastq"]);
        expect(armsIn(replay)).toEqual([]);
    });

    it("two described files that change places change their words", () => {
        const keys = new Map([
            ["reads/s02_L1.fastq", "k-sheet"],
            [SHEET.path, "k-s02"],
        ]);
        expect(notesOf(full(absorbed([...reads(4), SHEET, README], { keys })))).toMatchObject({
            "reads/s02_L1.fastq": "The samples.",
            [SHEET.path]: "The repeat of sample 2.",
        });
    });

    it("follows a path that a group names", () => {
        const item = PRIOR.items.find(({ id }) => id === "group/reads");
        if (item === undefined) throw new Error("no group");
        const tables = {
            ...item,
            id: "group/tables",
            target: { kind: "group" as const, name: "tables", members: [{ kind: "paths" as const, paths: [SHEET.path] }] },
        };
        const keys = new Map([...KEYS].map(([path, key]) => [key === "k-sheet" ? DESIGN.path : path, key]));

        const replay = full(absorbed([...reads(4), DESIGN, README], { prior: { ...PRIOR, items: [...PRIOR.items, tables] }, keys }));

        expect(replay.resolution.memberPaths.get("group/tables")).toEqual([DESIGN.path]);
    });

    it("finds a file by its path when it has no key", () => {
        expect(notesOf(full(absorbed([...reads(4), SHEET, README], { keys: new Map() })))[SHEET.path]).toBe("The samples.");
    });
});

describe("the words on the key of a file", () => {
    const words = (path: string, description: string): WordsOnFile => ({ path, isDataset: false, note: { title: "T", description, kind: "document" } });

    it("scenario: A described file comes from another drive", () => {
        const replay = full(absorbed([...reads(4), SHEET, README, file("extra/notes.txt", "text")], { words: [words("extra/notes.txt", "The notes.")] }));
        expect(notesOf(replay)["extra/notes.txt"]).toBe("The notes.");
    });

    it("win over the stored note of the same file, and give one note", () => {
        const { resolution } = full(absorbed([...reads(4), SHEET, README], { words: [words(SHEET.path, "The newer words.")] }));
        expect(resolution.errors).toEqual([]);
        expect(resolution.items.filter(({ id }) => id === SHEET.path).map(({ note }) => note?.description)).toEqual(["The newer words."]);
    });

    it("say nothing about a file that the scan does not keep", () => {
        expect(notesOf(full(absorbed([...reads(4), SHEET, README], { words: [words("out/A/de.csv", "An output.")] })))["out/A/de.csv"]).toBeUndefined();
    });
});

/** The data-profile-init spec: what a submission means over the scanned files, and that each kept file counts one time. */

import { describe, expect, it } from "bun:test";

import { detectSets } from "../../input-scan/detect-sets.js";
import { buildSetMenu } from "../../input-scan/menu.js";
import type { ScannedFile } from "../../input-scan/types.js";
import { presentAt, presentFind } from "../../lib/present.js";
import { MAX_STORED_PATHS, noteFormOf, type NotedTarget } from "../../notes/note-targets.js";
import { ProfileSubmissionSchema, type SubmittedOverview } from "../../schemas/data-profile-schemas.js";
import { formatResolutionErrors, resolveProfile, type ProfileResolution } from "../data-profile-resolve.js";
import { columnKey, type ColumnRead } from "../profile-columns.js";

function file(path: string, format = "csv"): ScannedFile {
    return { path, size: 10, extensions: [format], format };
}

/** Deterministic PRNG (mulberry32): the low bits of a power-of-two LCG cycle, and a cycle would generate one partition only. */
function rng(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const FILES = [
    ...Array.from({ length: 30 }, (_, i) => file(`cgm/subject_${String((i % 10) + 1).padStart(3, "0")}_visit_${Math.floor(i / 10) + 1}.csv`)),
    file("cgm/participants.csv"),
    file("README.md", "markdown"),
    file(".DS_Store", "unknown"),
];
const detected = detectSets(FILES);
const menu = buildSetMenu(detected);
const readings = presentFind(menu.sets, (set) => set.pathTemplate.includes("visit"));
const visit = presentFind(readings.slots, (slot) => slot.distinctValues === 3);

const READINGS: NotedTarget = {
    target: { kind: "group", name: "glucose readings", members: [{ kind: "set", setId: readings.id }] },
    note: { description: "The glucose readings of one subject at one visit.", kind: "measurements" },
};
const SHEET: NotedTarget = { target: { kind: "file", path: "cgm/participants.csv" }, note: { description: "The arm of each subject.", kind: "sample-sheet" } };
const README: NotedTarget = { target: { kind: "file", path: "README.md" }, note: { title: "The study", description: "The study.", kind: "document" } };

function overview(varies: SubmittedOverview["varies"] = []): SubmittedOverview {
    return { summary: "Glucose of 10 subjects at 3 visits.", organism: null, varies };
}

function resolve(
    entries: NotedTarget[],
    varies: SubmittedOverview["varies"] = [],
    columns: [{ path: string; column: string }, ColumnRead][] = [],
    final = false,
): ProfileResolution {
    return resolveProfile(
        { entries, overview: overview(varies) },
        { detected, menu, columns: new Map(columns.map(([place, read]) => [columnKey(place), read])), fileKeys: new Map(), final, leftOut: new Set() },
    );
}

/** Each kept file counts one time, over the items that no other item holds. */
function expectAccounting(resolution: ProfileResolution): void {
    const counted = resolution.items.filter((item) => item.within === null).flatMap((item) => [...(resolution.memberPaths.get(item.id) ?? [])]);
    expect(new Set(counted).size).toBe(counted.length);
    expect(counted).toHaveLength(resolution.partition.keptFiles);
    expect(resolution.partition.keptFiles).toBe(detected.keptFileCount);
}

describe("Each kept file is covered one time", () => {
    it("the accounting sums, and the quarantined files count apart", () => {
        const resolution = resolve([READINGS, SHEET, README]);

        expect(resolution.errors).toEqual([]);
        expect(resolution.unclaimed).toEqual([]);
        expectAccounting(resolution);
        expect(resolution.partition).toMatchObject({ scannedFiles: 33, keptFiles: 32, unclassifiedFiles: 0, quarantine: { count: 1 } });
    });

    it("keeps facts and notes apart in each item", () => {
        const [group] = resolve([READINGS, SHEET, README]).items;

        expect(group?.note).toEqual(READINGS.note);
        expect(group?.facts).toMatchObject({ members: 30, files: 30, bytes: 300 });
    });

    it("unclaimed files are visible, and the agent gets their paths", () => {
        const resolution = resolve([READINGS]);

        expect(resolution.unclaimed).toEqual(["cgm/participants.csv", "README.md"]);
        expect(formatResolutionErrors(resolution)).toContain("- cgm/participants.csv");
        expect(resolution.items.at(-1)).toMatchObject({ target: { kind: "unclassified", paths: ["cgm/participants.csv", "README.md"] }, note: null });
        expectAccounting(resolution);
    });

    it("a last submission with a wrong path keeps its good notes", () => {
        const wrong: NotedTarget = { target: { kind: "file", path: "gone.csv" }, note: SHEET.note };
        const resolution = resolve([READINGS, wrong], [], [], true);

        expect(resolution.items.map((item) => item.id)).toEqual(["group/glucose-readings", "unclassified"]);
        expectAccounting(resolution);
    });

    it("a still-contested file on the last round is swept, not awarded", () => {
        const again: NotedTarget = {
            target: { kind: "group", name: "first", members: [{ kind: "paths", paths: ["cgm/subject_001_visit_1.csv"] }] },
            note: READINGS.note,
        };
        const resolution = resolve([READINGS, again, SHEET, README], [], [], true);

        expect(resolution.unclaimed).toEqual(["cgm/subject_001_visit_1.csv"]);
        expect(resolution.partition.contested).toEqual({ files: 1, sample: ["cgm/subject_001_visit_1.csv"] });
        expectAccounting(resolution);
    });

    it("sums for generated groups of paths, with overlaps and with a rest", () => {
        const paths = FILES.filter((entry) => entry.path !== ".DS_Store").map((entry) => entry.path);
        for (let seed = 1; seed <= 200; seed++) {
            const next = rng(seed);
            const entries = Array.from({ length: 1 + Math.floor(next() * 5) }, (_, index): NotedTarget => {
                const picked = paths.filter(() => next() < 0.3);
                return {
                    target: { kind: "group", name: `g${index}`, members: [{ kind: "paths", paths: picked.length === 0 ? [presentAt(paths, 0)] : picked }] },
                    note: null,
                };
            });
            expectAccounting(resolve(entries, [], [], true));
            expectAccounting(resolve(entries, [], [], false));
        }
    });

    it("stores a bounded part of a large rest, and counts all of it", () => {
        const many = detectSets(Array.from({ length: MAX_STORED_PATHS + 50 }, (_, i) => file(`raw/r${i}.csv`)));
        const { items, partition } = resolveProfile(
            { entries: [], overview: null },
            { detected: many, menu: buildSetMenu(many), columns: new Map(), fileKeys: new Map(), final: true, leftOut: new Set() },
        );

        expect(items[0]?.target).toMatchObject({ kind: "unclassified" });
        expect(items[0]?.target.kind === "unclassified" && items[0].target.paths).toHaveLength(MAX_STORED_PATHS);
        expect(partition.unclassifiedFiles).toBe(MAX_STORED_PATHS + 50);
    });
});

describe("A variation names where it shows", () => {
    const arm = { path: "cgm/participants.csv", column: "arm" };

    it("carries the values that the host read in a column", () => {
        const values = { distinct: 2, sample: ["metformin", "placebo"], wholeFile: true };
        const { overview: resolved } = resolve(
            [READINGS, SHEET, README],
            [{ name: "arm", seenIn: [{ kind: "column", ...arm }] }],
            [[arm, { kind: "values", values }]],
        );

        expect(resolved?.varies).toEqual([{ name: "arm", seenIn: [{ kind: "column", ...arm, values }] }]);
    });

    it("carries the count and the values of a position of a file name, with the items that hold it", () => {
        const { overview: resolved } = resolve(
            [READINGS, SHEET, README],
            [{ name: "visit", seenIn: [{ kind: "name", setId: readings.id, slotId: visit.id }] }],
        );

        expect(resolved?.varies[0]?.seenIn).toEqual([
            {
                kind: "name",
                template: readings.pathTemplate,
                slotIndex: readings.slots.indexOf(visit),
                items: ["group/glucose-readings"],
                values: { distinct: 3, sample: ["1", "2", "3"] },
            },
        ]);
    });

    it("says that the host has no values for a file that it cannot read", () => {
        const { overview: resolved, errors } = resolve(
            [READINGS, SHEET, README],
            [{ name: "arm", seenIn: [{ kind: "column", ...arm }] }],
            [[arm, { kind: "unreadable" }]],
        );

        expect(errors).toEqual([]);
        expect(resolved?.varies[0]?.seenIn[0]).toMatchObject({ values: null });
    });

    it("refuses a column that is not there, and names the columns of the table", () => {
        const { errors } = resolve(
            [READINGS, SHEET, README],
            [{ name: "arm", seenIn: [{ kind: "column", ...arm }] }],
            [[arm, { kind: "no_column", columns: ["subject", "group"] }]],
        );

        expect(errors).toEqual(['varies "arm": cgm/participants.csv has no column "arm". Its columns: subject, group.']);
    });

    it("refuses a slot that is not on the menu", () => {
        const { errors } = resolve([READINGS, SHEET, README], [{ name: "visit", seenIn: [{ kind: "name", setId: readings.id, slotId: "none" }] }]);
        expect(errors).toEqual([`varies "visit": no slot "none" of "${readings.id}" is on the menu.`]);
    });

    it("a variation with no place, or with a stated value, is no valid submission", () => {
        const submit = (varies: unknown): ReturnType<typeof ProfileSubmissionSchema.safeParse> =>
            ProfileSubmissionSchema.safeParse({ notes: [noteFormOf(README)], summary: "s", organism: null, varies });

        expect(submit([{ name: "arm", seenIn: [] }]).error?.issues[0]).toMatchObject({ code: "too_small" });
        expect(submit([{ name: "arm", seenIn: [{ kind: "column", ...arm, values: ["placebo"] }] }]).error?.issues[0]).toMatchObject({
            code: "unrecognized_keys",
        });
    });
});

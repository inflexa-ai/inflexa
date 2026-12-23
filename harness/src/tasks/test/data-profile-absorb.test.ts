/** The index-root-data-profile spec: a stored profile replays against a fresh scan with no model. */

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
import { absorbDescribed, absorbProfile, renderAbsorbDelta, replayReadoutTargets, type AbsorbOutcome } from "../data-profile-absorb.js";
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

/** A stored profile of a tree: a group of the reads that shows the samples, a note on one read, a note on the sheet, and the README left out. */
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
        varies: [{ name: "sample", seenIn: [{ kind: "name" as const, setId: set.id, slotId: sample.id }] }],
    };
    const resolution = resolveProfile({ entries, overview }, { detected, menu, columns: new Map(), final: true, leftOut: new Set() });
    return buildDataProfileResult(resolution, { count: 1, digest: "d" }, "2026-12-22T08:00:00.000Z");
}

const PRIOR = profileOf(treeOf([...reads(4), SHEET, README]));

function absorb(files: ScannedFile[], prior: DataProfileResult | null = PRIOR): AbsorbOutcome {
    const { detected, menu } = treeOf(files);
    return absorbProfile(prior, detected, menu, new Map());
}

function full(outcome: AbsorbOutcome): Extract<AbsorbOutcome, { kind: "full" }> {
    if (outcome.kind !== "full") throw new Error(`expected a full absorb, got ${JSON.stringify(outcome)}`);
    return outcome;
}

describe("Structurally familiar new files are absorbed without a model", () => {
    it("template-matching files join their group, and the facts and the values are computed again", () => {
        const { resolution } = full(absorb([...reads(9), SHEET, README]));

        expect(resolution.items[0]).toMatchObject({ id: "group/reads", facts: { members: 9 } });
        expect(resolution.overview?.varies[0]?.seenIn[0]?.values?.distinct).toBe(9);
    });

    it("a new member keeps the notes of its group and the note of each file", () => {
        const { resolution } = full(absorb([...reads(9), SHEET, README]));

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

        const { resolution } = full(absorbProfile(prior, detected, menu, new Map()));

        expect(resolution.items.find((item) => item.target.kind === "unclassified")?.target).toEqual({ kind: "unclassified", paths: ["README.md", heldOut] });
        expect(resolution.items[0]?.facts.members).toBe(3);
    });

    it("a file that changed in place keeps its note and gives its new header", () => {
        const { detected, menu } = treeOf([...reads(4), SHEET, README], { path: "meta/sheet.csv", fields: { columns: "sample, arm, dose" } });
        const { resolution } = full(absorbProfile(PRIOR, detected, menu, new Map()));

        const sheet = resolution.items.find((item) => item.id === "meta/sheet.csv");
        expect(sheet?.note?.description).toBe("The samples.");
        expect(sheet?.facts.header?.fields).toEqual({ columns: "sample, arm, dose" });
        expect(replayReadoutTargets(detected, PRIOR).map((target) => target.path)).toContain("meta/sheet.csv");
    });

    it("the agent of new files gets its submission accepted without a note on a file that the earlier profile left out", async () => {
        const { detected, menu } = treeOf([...reads(4), SHEET, README, file("extra/notes.txt", "text")]);
        const outcome = absorbProfile(PRIOR, detected, menu, new Map());
        if (outcome.kind !== "partial") throw new Error(`expected a partial absorb, got ${outcome.kind}`);
        const { ctx } = makeToolContext();
        const fs = createWorkspaceFilesystem(
            diskReads({
                resolveProjectView: () => Promise.reject(new Error("no read")),
                resolveWorkspaceRoot: () => Promise.reject(new Error("no read")),
            }),
        );
        const scan = { fs, session: ctx.session, detected, menu };
        const notes = [
            ...outcome.replayed.entries,
            { target: { kind: "file" as const, path: "extra/notes.txt" }, note: { title: "Notes", description: "The notes.", kind: "document" as const } },
        ];
        const submission = ProfileSubmissionSchema.parse({ notes: notes.map(noteFormOf), ...outcome.replayed.overview });

        const submit = async (leftOut: ReadonlySet<string>) => (await createSubmitProfileTool({ ...scan, leftOut }).execute(submission, ctx))._unsafeUnwrap();

        expect(await submit(outcome.rest)).toMatchObject({ status: "accepted" });
        expect(await submit(new Set())).toMatchObject({ status: "needs_repair" });
    });

    it("an unchanged tree gives the same record, and the same files stay in the rest", () => {
        const { resolution } = full(absorb([...reads(4), SHEET, README]));

        expect(buildDataProfileResult(resolution, PRIOR.inputSignature, PRIOR.profiledAt)).toEqual(PRIOR);
        expect(resolution.unclaimed).toEqual([]);
    });

    it("a variation names the same slot when another set comes first in the fresh scan", () => {
        const larger = Array.from({ length: 40 }, (_, i) => file(`align/a${String(i + 1).padStart(2, "0")}_L1.bam`, "bam"));
        const fresh = treeOf([...larger, ...reads(4), SHEET, README]);
        expect(fresh.menu.sets[0]?.pathTemplate).toStartWith("align/");

        const outcome = absorbProfile(PRIOR, fresh.detected, fresh.menu, new Map());

        expect(outcome.kind).toBe("partial");
        const place = outcome.kind === "partial" ? outcome.resolution.overview?.varies[0]?.seenIn[0] : undefined;
        expect(place).toEqual(PRIOR.overview?.varies[0]?.seenIn[0]);
    });

    it("novel files give the agent the stored notes in fresh ids, and only the new paths", () => {
        const outcome = absorb([...reads(4), SHEET, README, file("extra/notes.txt", "text")]);
        if (outcome.kind !== "partial") throw new Error(`expected a partial absorb, got ${outcome.kind}`);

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
        const outcome = absorb([...reads(4), SHEET, README, file("extra/notes.txt", "text")], untitled);
        if (outcome.kind !== "partial") throw new Error(`expected a partial absorb, got ${outcome.kind}`);

        const text = renderAbsorbDelta(outcome);

        expect(text).toContain('{"target":{"kind":"file","path":"meta/sheet.csv"},"description":"The samples."');
        expect(text).toContain("Add a title to an earlier note on a file or a dataset that has none.");
    });

    it.each([
        ["the template of a group", [SHEET, README], "reads/"],
        ["a file with a note", [...reads(4), README], "meta/sheet.csv"],
    ])("strands loudly when %s is gone", (_what, files, named) => {
        const outcome = absorb(files);
        expect(outcome.kind).toBe("stranded");
        expect(outcome.kind === "stranded" && outcome.reason).toContain(named);
    });

    it("only drops the note on a member that is gone, because its group still covers the rest", () => {
        const { resolution } = full(absorb([...reads(5).filter((read) => !read.path.includes("s02")), SHEET, README]));
        expect(resolution.items.map((item) => item.id)).toEqual(["group/reads", "meta/sheet.csv", "unclassified"]);
    });

    it("has nothing to replay for a first profile and for a profile of facts only", () => {
        expect(absorb([SHEET], null)).toEqual({ kind: "none" });
        expect(absorb([SHEET], { ...PRIOR, overview: null })).toEqual({ kind: "none" });
    });
});

describe("a refresh of the facts", () => {
    it("keeps each note that still resolves when another one does not", () => {
        const { detected, menu } = treeOf([...reads(4), README]);
        const described = absorbDescribed(PRIOR, detected, menu, new Map());

        expect(described?.replayed.entries.map((entry) => entry.note?.description)).toEqual(["Reads of one sample.", "The repeat of sample 2."]);
        expect(described?.leftOut).toEqual(new Set(["README.md"]));
    });
});

/** The rows of a completed profile in the file index (data-profile-init spec, "A completed profile is stored and indexed"). */

import { describe, expect, it } from "bun:test";

import { fileItem, groupItem, overview, profileResult } from "../../contracts/__fixtures__/data-profile.js";
import { fileIndexText, noteText } from "../../workspace/file-index-writes.js";
import { buildProfileIndexRows } from "../data-profile-index.js";

const ROOT = "/project/src1";
const GROUP_NOTE = { description: "The glucose readings of one subject at one visit.", kind: "measurements" } as const;
const SHEET_NOTE = { description: "The arm of each subject.", kind: "sample-sheet", watchOut: "Subject 7 has two arms." } as const;

const RESULT = profileResult(
    [
        groupItem("readings", `${ROOT}/cgm/subject_{}_visit_{}.csv`, GROUP_NOTE, { members: 3000, files: 3000, formats: [{ format: "csv", count: 3000 }] }),
        fileItem(`${ROOT}/meta/sheet.csv`, SHEET_NOTE),
        fileItem(`${ROOT}/meta/undescribed.csv`, null),
        { ...fileItem(`${ROOT}/lost.txt`, null), id: "unclassified", target: { kind: "unclassified", paths: [`${ROOT}/lost.txt`] } },
    ],
    {
        overview: overview({
            varies: [
                {
                    name: "arm",
                    seenIn: [
                        {
                            kind: "column",
                            path: `${ROOT}/meta/sheet.csv`,
                            column: "arm",
                            values: { distinct: 2, sample: ["metformin", "placebo"], wholeFile: true },
                        },
                    ],
                },
            ],
        }),
    },
);

describe("A completed profile is stored and indexed", () => {
    const rows = buildProfileIndexRows({ result: RESULT, root: ROOT });

    it("one hit for many equal files: a group is one row, and a member with no note has none", () => {
        expect(rows.map((row) => [row.type, row.entry])).toEqual([
            ["input-group", "group/readings"],
            ["input", "meta/sheet.csv"],
            ["input-dimension", "dimension/arm"],
        ]);
    });

    it("the row of a group holds its note, its count, and its pattern", () => {
        expect(rows[0]).toMatchObject({
            dataType: "measurements",
            format: "csv",
            details: { count: 3000, pathPattern: `${ROOT}/cgm/subject_{}_visit_{}.csv` },
        });
        expect(rows[0]?.description).toContain(GROUP_NOTE.description);
    });

    it("the embedded text of a file holds its kind, its description, and its warning", () => {
        const row = rows[1];
        expect(row === undefined ? "" : fileIndexText(row)).toBe(`meta/sheet.csv | sample-sheet | csv | ${noteText(SHEET_NOTE)}`);
    });

    it("the row of a variation names the column and its count, and holds no cell of it", () => {
        expect(rows[2]?.description).toContain("2 values");
        expect(JSON.stringify(rows[2])).not.toContain("metformin");
    });

    it("the row of a variation says that a count covers only the first rows", () => {
        const place = { kind: "column" as const, path: `${ROOT}/meta/sheet.csv`, column: "day", values: { distinct: 7, sample: ["d0"], wholeFile: false } };
        const [row] = buildProfileIndexRows({ result: profileResult([], { overview: overview({ varies: [{ name: "day", seenIn: [place] }] }) }), root: ROOT });
        expect(row?.description).toContain("7 values in the first rows");
        expect(row?.details?.seenIn).toEqual([{ kind: "column", path: `${ROOT}/meta/sheet.csv`, column: "day", distinct: 7, wholeFile: false }]);
    });

    it("two variations whose names give one slug have a row each", () => {
        const place = { kind: "column" as const, path: `${ROOT}/meta/sheet.csv`, column: "dose", values: null };
        const twice = profileResult([], { overview: overview({ varies: ["Dose (mg)", "dose/mg"].map((name) => ({ name, seenIn: [place] })) }) });
        expect(buildProfileIndexRows({ result: twice, root: ROOT }).map((row) => row.entry)).toEqual(["dimension/dose-mg", "dimension/dose-mg-2"]);
    });

    it("gives a described object the default tier", () => {
        const object = profileResult([fileItem(`${ROOT}/atlas.h5ad`, { description: "Lung cells.", kind: "single-cell" })]);
        expect(buildProfileIndexRows({ result: object, root: ROOT })[0]).toMatchObject({ entry: "atlas.h5ad", tier: undefined });
    });

    it("has no row for a path outside the root of its owner", () => {
        const outside = profileResult([fileItem("/project/other/x.csv", SHEET_NOTE)], { overview: null });
        expect(buildProfileIndexRows({ result: outside, root: ROOT })).toEqual([]);
    });
});

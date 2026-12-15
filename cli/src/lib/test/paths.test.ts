import { describe, expect, test } from "bun:test";

import { pinnedFolder } from "../paths.ts";

describe("pinnedFolder", () => {
    const root = "/data/trial/.inflexa/analyses/qc";

    test("an item below a step folder pins to the step folder, which no sandbox can replace", () => {
        expect(pinnedFolder(`${root}/runs/r1/s1/work/out/x.command`, false)).toBe(`${root}/runs/r1/s1`);
        expect(pinnedFolder(`${root}/runs/r1/s1/work`, true)).toBe(`${root}/runs/r1/s1`);
    });

    test("the step folder pins to itself", () => {
        expect(pinnedFolder(`${root}/runs/r1/s1`, true)).toBe(`${root}/runs/r1/s1`);
    });

    test("an item above the step level, or under a session tail, pins to the workspace root", () => {
        expect(pinnedFolder(`${root}/runs/r1`, true)).toBe(root);
        expect(pinnedFolder(`${root}/conversation-sessions/t1/table.csv`, false)).toBe(root);
        expect(pinnedFolder(`${root}/x.url`, false)).toBe(root);
        expect(pinnedFolder(root, true)).toBe(root);
    });

    test("outside a workspace, a folder pins itself and a file the folder that holds it", () => {
        expect(pinnedFolder("/Users/me/Downloads/Tool.app", true)).toBe("/Users/me/Downloads/Tool.app");
        expect(pinnedFolder("/data/trial/counts.csv", false)).toBe("/data/trial");
    });

    test("the outermost workspace root wins over the same names that an agent makes below it", () => {
        expect(pinnedFolder(`${root}/runs/r1/s1/work/.inflexa/analyses/z/runs/a/b/x`, false)).toBe(`${root}/runs/r1/s1`);
    });

    test("a folder whose name only resembles the layout is no workspace", () => {
        expect(pinnedFolder("/data/inflexa/analyses/qc/x.csv", false)).toBe("/data/inflexa/analyses/qc");
    });
});

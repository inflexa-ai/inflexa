import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import type { DeadAnchorView, PruneAnchorsResponse } from "../../../api/anchors.ts";
import { fakeClient } from "../../../test_support/fake_client.ts";
import { anchorPrune } from "../anchors.ts";

const lines: string[] = [];
let restore = (): void => {};

beforeEach(() => {
    lines.length = 0;
    const log = spyOn(console, "log").mockImplementation((line: string) => {
        lines.push(line);
    });
    restore = () => log.mockRestore();
});

afterEach(() => {
    restore();
});

const clear: DeadAnchorView = { anchorId: "D1", path: "/work/a", analysisCount: 1 };
const warned: DeadAnchorView = {
    anchorId: "D2",
    path: "/Volumes/usb/b",
    analysisCount: 2,
    warnings: [
        { path: "/Volumes", reason: "drive" },
        { path: "/work/locked", reason: "unreadable" },
    ],
};

const nothing: PruneAnchorsResponse = { dryRun: true, dead: [], pruned: [], skipped: [], purged: 0 };

/** Run the command with a yes to the question. Gives the questions and the body of each request. */
async function pruneWith(
    preview: Partial<PruneAnchorsResponse>,
    outcome: Partial<PruneAnchorsResponse> = {},
    interactive = true,
): Promise<{ questions: string[]; bodies: unknown[] }> {
    const { opts, requests } = fakeClient(() => ({
        status: 200,
        body: requests.length === 1 ? { ...nothing, ...preview } : { ...nothing, dryRun: false, ...outcome },
    }));
    const questions: string[] = [];
    const confirm = (question: string): Promise<boolean> => {
        questions.push(question);
        return Promise.resolve(true);
    };
    await anchorPrune(opts, { interactive: () => interactive, confirm });
    return { questions, bodies: requests.map((r) => r.body) };
}

describe("inflexa prune", () => {
    test("a line with a warning names the place, the question counts the warnings, and the yes accepts them (scenario: The question counts the warnings)", async () => {
        const { questions, bodies } = await pruneWith({ dead: [clear, warned] });
        expect(lines.slice(0, 4)).toEqual([
            "Found 2 anchor(s) whose folders are gone:",
            "  D1  /work/a  (1 analyses)",
            "  D2  /Volumes/usb/b  (2 analyses)",
            "    Warning: /Volumes can be the place of a drive that is not connected, and 1 more place(s) gave no clear answer. The folder can still be there.",
        ]);
        expect(questions).toEqual(["Delete these anchors and their analyses? 1 of 2 have a warning."]);
        expect(bodies[1]).toMatchObject({ anchorIds: ["D1", "D2"], accepted: [{ anchorId: "D2", warnings: warned.warnings }] });
    });

    test("a place in the warnings of each line shows one time above the list, with what to do (scenario: One place for all lines)", async () => {
        const both: DeadAnchorView = { ...clear, warnings: [{ path: "/work/locked", reason: "unreadable" }] };
        const { questions, bodies } = await pruneWith({ dead: [both, warned] });
        expect(lines.slice(0, 5)).toEqual([
            "Warning for each folder of the list: the server cannot read /work/locked. Give the server access to it, or repair its marker .inflexa/id, then run `inflexa prune` again.",
            "Found 2 anchor(s) whose folders are gone:",
            "  D1  /work/a  (1 analyses)",
            "  D2  /Volumes/usb/b  (2 analyses)",
            "    Warning: /Volumes can be the place of a drive that is not connected. The folder can still be there.",
        ]);
        expect(questions).toEqual(["Delete these anchors and their analyses? 2 of 2 have a warning."]);
        expect(bodies[1]).toMatchObject({
            accepted: [
                { anchorId: "D1", warnings: both.warnings },
                { anchorId: "D2", warnings: warned.warnings },
            ],
        });
    });

    test("a drive that is not connected and that is in each line asks the person to connect it (scenario: One place for all lines)", async () => {
        const place = { path: "/net/lab", reason: "no_answer" as const };
        await pruneWith({ dead: ["D1", "D2"].map((anchorId) => ({ ...clear, anchorId, warnings: [place] })) });
        expect(lines.filter((line) => line.includes("Warning"))).toEqual([
            "Warning for each folder of the list: /net/lab does not answer. Connect its drive, then run `inflexa prune` again.",
        ]);
    });

    test("with no warning, the question names none", async () => {
        const { questions, bodies } = await pruneWith({ dead: [clear] });
        expect(questions).toEqual(["Delete these anchors and their analyses?"]);
        expect(bodies[1]).toMatchObject({ anchorIds: ["D1"], accepted: [] });
    });

    test("an anchor whose recorded folder gives no clear answer is named, and nothing is asked", async () => {
        const { questions } = await pruneWith({
            kept: [
                { anchorId: "D3", path: "/net/c", places: [{ path: "/net/c", reason: "no_answer" }] },
                { anchorId: "D4", path: "/work/d", places: [{ path: "/work/d", reason: "unreadable" }] },
            ],
        });
        expect(lines).toEqual([
            "Nothing to prune.",
            "  Kept anchor D3  /net/c: /net/c does not answer.",
            "  Kept anchor D4  /work/d: the server cannot read /work/d.",
        ]);
        expect(questions).toEqual([]);
    });

    test("when no person sees the list, no warning is accepted, and the command names what it kept (scenario: A prune with no terminal)", async () => {
        const kept = [{ anchorId: "D2", path: warned.path, places: [{ path: "/Volumes", reason: "drive" as const }] }];
        const { bodies } = await pruneWith({ dead: [clear, warned] }, { pruned: ["D1"], kept }, false);
        expect(bodies[1]).toMatchObject({ accepted: [] });
        expect(lines.slice(-2)).toEqual([
            "Pruned 1 anchor(s).",
            "  Kept anchor D2  /Volumes/usb/b: /Volumes can be the place of a drive that is not connected.",
        ]);
    });

    test("one anchor, and a place that only some lines have, give no warning above the list", async () => {
        await pruneWith({ dead: [warned] });
        await pruneWith({ dead: [clear, warned, { ...warned, anchorId: "D3" }] });
        expect(lines.filter((line) => line.startsWith("Warning"))).toEqual([]);
    });

    test("a control character in the name of a folder does not reach the terminal", async () => {
        await pruneWith({ kept: [{ anchorId: "D3", path: "/net/\u001b[2Kc", places: [{ path: "/net/\rc", reason: "unreadable" }] }] });
        expect(lines[1]).toBe("  Kept anchor D3  /net/[2Kc: the server cannot read /net/c.");
    });
});

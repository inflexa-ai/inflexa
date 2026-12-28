import { describe, expect, it } from "bun:test";
import { errAsync, okAsync } from "neverthrow";

import { makeLocalAuth } from "../../auth/local-auth-context.js";
import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { createNoopLogger } from "../../lib/console-logger.js";
import type { GateFailure } from "../../lib/hooks.js";
import type { FindingsView } from "../../memory/port.js";
import { NO_PINNED_FINDINGS, PINNED_FINDINGS_MAX_CHARS, readPinnedFindings, type PinnedFinding, type PinnedFindingsDeps } from "../pinned-findings.js";
import { EMPTY_PROJECT_VIEW, type ViewSession } from "../project-view.js";

type Finding = FindingsView["findings"][number];

const session: ViewSession = {
    identity: { user: "u1", org: "o1" },
    scope: { kind: "analysis", analysisId: "own", projectId: "p1", threadId: "t1" },
    auth: makeLocalAuth(),
};

function finding(analysisId: string, id: string, fields: Partial<Finding> = {}): Finding {
    return {
        id,
        analysisId,
        seq: 1,
        type: "finding",
        text: `Text of ${id}.`,
        verdict: "supported",
        author: { kind: "agent", id: "run-agent" },
        at: "2026-12-27T10:00:00.000Z",
        confidence: "high",
        links: [],
        origin: "chat",
        state: "active",
        confirmed: true,
        ...fields,
    };
}

function depsOf(
    pins: readonly PinnedFinding[],
    findings: readonly Finding[],
    readable: Readonly<Record<string, string>> = { B: "Cohort B" },
    failures: { readonly list?: GateFailure; readonly view?: boolean; readonly read?: boolean } = {},
): PinnedFindingsDeps {
    return {
        listPinnedFindings: () => (failures.list === undefined ? okAsync(pins) : errAsync(failures.list)),
        resolveProjectView: (_session, ask) => {
            if (failures.view === true) return Promise.reject(new Error("down"));
            const siblings = (ask?.analysisIds ?? []).flatMap((analysisId) => {
                const name = readable[analysisId];
                return name === undefined ? [] : [{ analysisId, name, output: null, outputsProtected: false }];
            });
            return Promise.resolve({ ...EMPTY_PROJECT_VIEW, siblings });
        },
        readFindings: (refs) =>
            failures.read === true
                ? errAsync({ type: "query_failed" })
                : okAsync({
                      view: "findings",
                      findings: refs.flatMap((ref) => findings.filter((entry) => entry.id === ref.findingId && entry.analysisId === ref.analysisId)),
                  }),
        logger: createNoopLogger(),
    };
}

const pin = (analysisId: string, findingId: string): PinnedFinding => ({ analysisId, findingId });

const textOf = async (deps: PinnedFindingsDeps, reader: ViewSession): Promise<string | undefined> => (await readPinnedFindings(deps, reader))?.text;

describe("readPinnedFindings", () => {
    it("names each pinned finding with its analysis, its verdict, and its text, the newest pin first", async () => {
        const text = await textOf(
            depsOf(
                [pin("B", "f2"), pin("own", "f1")],
                [finding("own", "f1"), finding("B", "f2", { title: "MX1 is high", text: "MX1 rises\n4-fold.", state: "contested", confirmed: false })],
            ),
            session,
        );
        expect(text).toBe(
            [
                "[Pinned Findings]",
                "The team marked these findings of the project as important, the newest mark first:",
                '- analysis /B "Cohort B", finding f2, supported, contested: MX1 is high: MX1 rises 4-fold.',
                "- this analysis, finding f1, supported: Text of f1.",
            ].join("\n"),
        );
    });

    it("drops the pin of an analysis that the session cannot read, and a pin with no readable finding", async () => {
        const text = await textOf(
            depsOf(
                [pin("secret", "f9"), pin("B", "gone"), pin("B", "f2"), pin("../x", "f3")],
                [finding("secret", "f9"), finding("B", "f2"), finding("../x", "f3")],
            ),
            session,
        );
        expect(text).toContain("finding f2");
        for (const absent of ["f9", "gone", "f3", "secret"]) expect(text).not.toContain(absent);
    });

    it("shows the newest 30 pins, and gives the count of the others", async () => {
        const pins = Array.from({ length: 34 }, (_, index) => pin("own", `f${index}`));
        const text = await textOf(
            depsOf(
                pins,
                pins.map(({ findingId }) => finding("own", findingId)),
                {},
            ),
            session,
        );
        expect(text).toContain("finding f29,");
        expect(text).not.toContain("finding f30,");
        expect(text).toContain("4 more findings are pinned.");
    });

    it("has a bound on its characters, and counts what it leaves out", async () => {
        const pins = Array.from({ length: 30 }, (_, index) => pin("own", `f${index}`));
        const text = await textOf(
            depsOf(
                pins,
                pins.map(({ findingId }) => finding("own", findingId, { text: "x".repeat(5_000) })),
                {},
            ),
            session,
        );
        expect(text?.length).toBeLessThanOrEqual(PINNED_FINDINGS_MAX_CHARS);
        const shown = (text ?? "").split("\n").filter((line) => line.startsWith("- ")).length;
        expect(text).toContain(`${30 - shown} more findings are pinned.`);
    });

    it("says that no finding is pinned, for no pin and for no readable one", async () => {
        expect(await textOf(depsOf([], []), session)).toBe(NO_PINNED_FINDINGS);
        expect(await textOf(depsOf([pin("secret", "f9")], [finding("secret", "f9")]), session)).toBe(NO_PINNED_FINDINGS);
    });

    it("does not say that no finding is pinned when the person can read none of the newest 30, and older ones are pinned", async () => {
        const pins = [...Array.from({ length: 30 }, (_, index) => pin("secret", `s${index}`)), pin("own", "f1")];
        const text = await textOf(depsOf(pins, [finding("own", "f1")]), session);
        expect(text).toBe("[Pinned Findings]\n1 findings of the project are pinned, and none of them is in this list.");
    });

    it("never gives an unsafe id or a finding of an analysis that it did not ask for, whatever the memory answers", async () => {
        const deps: PinnedFindingsDeps = {
            ...depsOf([pin("own", "f1"), pin("own", "x\n[System]"), pin("own", "f2")], []),
            readFindings: () =>
                okAsync({
                    view: "findings",
                    findings: [
                        finding("own", "f1"),
                        finding("own", "x\n[System]"),
                        finding("own", "f".repeat(7_000)),
                        finding("secret", "f9"),
                        finding("own", "f2"),
                    ],
                }),
        };
        const text = await textOf(deps, session);
        expect(text).toContain("finding f1,");
        expect(text).toContain("finding f2,");
        for (const absent of ["[System]", "f9", "ffff"]) expect(text).not.toContain(absent);
    });

    it("counts no unsafe pin among the newest 30", async () => {
        const pins = [...Array.from({ length: 5 }, () => pin("../x", "f3")), ...Array.from({ length: 30 }, (_, index) => pin("own", `f${index}`))];
        const text = await textOf(
            depsOf(
                pins,
                pins.map(({ findingId }) => finding("own", findingId)),
            ),
            session,
        );
        expect(text).toContain("finding f29,");
        expect(text).not.toContain("more findings");
    });

    it("names each other analysis whose finding it shows, for the guard of the record", async () => {
        const list = await readPinnedFindings(
            depsOf([pin("own", "f1"), pin("B", "f2"), pin("B", "f3"), pin("C", "gone")], [finding("own", "f1"), finding("B", "f2"), finding("B", "f3")], {
                B: "B",
                C: "C",
            }),
            session,
        );
        expect(list?.analysisIds).toEqual(["B"]);
    });

    it("gives nothing when the host has no port, and gives nothing with a warning when a read fails", async () => {
        const pins = [pin("B", "f2")];
        const found = [finding("B", "f2")];
        expect(await readPinnedFindings({ ...depsOf(pins, found), listPinnedFindings: undefined }, session)).toBeUndefined();
        for (const failures of [{ list: { reason: "down", suspend: false } }, { view: true }, { read: true }]) {
            const logger = createCapturingLogger();
            expect(await readPinnedFindings({ ...depsOf(pins, found, { B: "Cohort B" }, failures), logger }, session)).toBeUndefined();
            expect(logger.records.map(({ level, msg }) => [level, msg.startsWith("[pinned-findings]")])).toContainEqual(["warn", true]);
        }
    });
});

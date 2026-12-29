import { describe, expect, it } from "bun:test";

import type { MemoryEntry, UserPreference } from "../port.js";
import {
    analysisNameOfGoal,
    buildCatchingUpView,
    buildEvidenceView,
    deriveEntries,
    goalChainOf,
    lexicalRelevanceScore,
    stepMemoryFromEntries,
    analysisSoFarOf,
} from "../derive.js";
import {
    MEMORY_CARD_MAX_CHARS,
    MEMORY_DELTA_MAX_CHARS,
    renderMemoryCard,
    renderMemoryDelta,
    renderPreferencesCard,
    renderReportMemorySeedFromView,
    REPORT_MEMORY_SEED_MAX_CHARS,
    stripPreferencesFromCard,
} from "../render.js";

function entry(overrides: Partial<MemoryEntry> & { id: string; seq: number; type: MemoryEntry["type"]; text: string }): MemoryEntry {
    return {
        author: { kind: "agent", id: "conversation-agent", chatId: "chat-1" },
        at: `2026-12-15T10:${String(overrides.seq).padStart(2, "0")}:00.000Z`,
        confidence: "medium",
        links: [],
        origin: "chat",
        ...overrides,
    };
}

function pref(overrides: Partial<UserPreference> & { id: string; seq: number; text: string }): UserPreference {
    return {
        orgId: "org-1",
        userId: "user-1",
        source: "observed",
        author: { kind: "agent", id: "conversation-agent-observer", chatId: "chat-1" },
        at: `2026-12-15T09:${String(overrides.seq).padStart(2, "0")}:00.000Z`,
        active: true,
        ...overrides,
    };
}

describe("deriveEntries — state, confidence, refutes, confirmation", () => {
    it("low-confidence entry changes no state and is never confirmed", () => {
        const f1 = entry({
            id: "E1",
            seq: 1,
            type: "finding",
            text: "IL16 elevated",
            confidence: "medium",
            links: [{ relation: "from_run", target: "run-1" }],
        });
        const f2 = entry({
            id: "E2",
            seq: 2,
            type: "finding",
            text: "Weak signal contradicts IL16",
            confidence: "low",
            links: [
                { relation: "from_run", target: "run-2" },
                { relation: "supersedes", target: "E1" },
            ],
            origin: "synthesis",
        });

        const derived = deriveEntries([f1, f2]);
        expect(derived.find((e) => e.id === "E1")?.state).toBe("active");
        expect(derived.find((e) => e.id === "E2")?.confirmed).toBe(false);
    });

    it("medium entry cannot supersede a high-confidence entry; high can supersede high or medium", () => {
        const f1 = entry({ id: "E1", seq: 1, type: "finding", text: "High finding", confidence: "high", links: [{ relation: "from_run", target: "run-1" }] });
        const f2 = entry({
            id: "E2",
            seq: 2,
            type: "finding",
            text: "Medium attempt",
            confidence: "medium",
            links: [{ relation: "supersedes", target: "E1" }],
            origin: "synthesis",
        });
        const f3 = entry({
            id: "E3",
            seq: 3,
            type: "finding",
            text: "High replacement",
            confidence: "high",
            links: [{ relation: "supersedes", target: "E1" }],
            origin: "synthesis",
        });

        expect(deriveEntries([f1, f2]).find((e) => e.id === "E1")?.state).toBe("active");
        expect(deriveEntries([f1, f2, f3]).find((e) => e.id === "E1")?.state).toBe("superseded");
    });

    it("automatic fold refute marks target contested; person or agent with quote_turn marks target refuted", () => {
        const f1 = entry({
            id: "E1",
            seq: 1,
            type: "finding",
            text: "AIMP1 lower in cases",
            confidence: "high",
            links: [{ relation: "from_run", target: "run-1" }],
        });
        const autoRefute = entry({
            id: "E2",
            seq: 2,
            type: "finding",
            text: "AIMP1 higher in PBMC",
            confidence: "high",
            origin: "synthesis",
            links: [
                { relation: "from_run", target: "run-2" },
                { relation: "refutes", target: "E1" },
            ],
        });
        const afterAuto = deriveEntries([f1, autoRefute]);
        expect(afterAuto.find((e) => e.id === "E1")?.state).toBe("contested");
        expect(afterAuto.find((e) => e.id === "E2")?.state).toBe("active");

        const personCitedRefute = entry({
            id: "E3",
            seq: 3,
            type: "decision",
            text: "User confirmed batch 1 had swapped labels",
            confidence: "high",
            origin: "chat",
            links: [
                { relation: "quote_turn", target: "chat-1:4" },
                { relation: "refutes", target: "E1" },
            ],
        });
        const afterPerson = deriveEntries([f1, autoRefute, personCitedRefute]);
        expect(afterPerson.find((e) => e.id === "E1")?.state).toBe("refuted");
    });

    it("confirms high findings and medium findings supported by another run or a person, never duplicates or same-run support", () => {
        const fHigh = entry({
            id: "E1",
            seq: 1,
            type: "finding",
            text: "High finding",
            confidence: "high",
            links: [{ relation: "from_run", target: "run-1" }],
        });
        const fMedSolo = entry({
            id: "E2",
            seq: 2,
            type: "finding",
            text: "Medium solo",
            confidence: "medium",
            links: [{ relation: "from_run", target: "run-1" }],
        });
        const fMedSameRun = entry({
            id: "E3",
            seq: 3,
            type: "finding",
            text: "Same-run support",
            confidence: "medium",
            links: [
                { relation: "from_run", target: "run-1" },
                { relation: "supports", target: "E2" },
            ],
        });
        const fMedCrossRun = entry({
            id: "E4",
            seq: 4,
            type: "finding",
            text: "Medium cross-run target",
            confidence: "medium",
            links: [{ relation: "from_run", target: "run-1" }],
        });
        const fRun2Support = entry({
            id: "E5",
            seq: 5,
            type: "finding",
            text: "Run 2 replication",
            confidence: "medium",
            links: [
                { relation: "from_run", target: "run-2" },
                { relation: "supports", target: "E4" },
            ],
        });
        const fMedPersonTarget = entry({
            id: "E6",
            seq: 6,
            type: "finding",
            text: "Medium person target",
            confidence: "medium",
            links: [{ relation: "from_run", target: "run-1" }],
        });
        const personSupport = entry({
            id: "E7",
            seq: 7,
            type: "decision",
            text: "Confirmed by wet lab",
            confidence: "high",
            author: { kind: "person", id: "user-1", chatId: "chat-1" },
            links: [{ relation: "supports", target: "E6" }],
        });
        const fDup = entry({
            id: "E8",
            seq: 8,
            type: "finding",
            text: "Duplicate of E1",
            confidence: "high",
            links: [
                { relation: "from_run", target: "run-2" },
                { relation: "duplicates", target: "E1" },
            ],
        });

        const derived = deriveEntries([fHigh, fMedSolo, fMedSameRun, fMedCrossRun, fRun2Support, fMedPersonTarget, personSupport, fDup]);
        const byId = new Map(derived.map((e) => [e.id, e]));
        expect(byId.get("E1")?.confirmed).toBe(true);
        expect(byId.get("E2")?.confirmed).toBe(false);
        expect(byId.get("E4")?.confirmed).toBe(true);
        expect(byId.get("E6")?.confirmed).toBe(true);
        expect(byId.get("E8")?.confirmed).toBe(false);
    });

    it("tracks refined, dropped, and answered states and builds goal chains without cycling", () => {
        const g1 = entry({
            id: "G1",
            seq: 1,
            type: "goal",
            text: "Explore qPCR array",
            confidence: "high",
            links: [{ relation: "quote_turn", target: "chat-1:0" }],
        });
        const g2 = entry({
            id: "G2",
            seq: 2,
            type: "goal",
            text: "Publish pilot manuscript",
            confidence: "high",
            links: [
                { relation: "quote_turn", target: "chat-1:5" },
                { relation: "refines", target: "G1" },
            ],
        });
        const q1 = entry({ id: "Q1", seq: 3, type: "question", text: "Does IL16 replicate?" });
        const f1 = entry({
            id: "F1",
            seq: 4,
            type: "finding",
            text: "IL16 fails replication",
            confidence: "high",
            links: [{ relation: "answers", target: "Q1" }],
        });
        const h1 = entry({ id: "H1", seq: 5, type: "hypothesis", text: "T-cell exhaustion drives response" });
        const d1 = entry({
            id: "D1",
            seq: 6,
            type: "decision",
            text: "Drop T-cell hypothesis",
            confidence: "high",
            links: [{ relation: "drops", target: "H1" }],
        });

        const derived = deriveEntries([g1, g2, q1, f1, h1, d1]);
        const byId = new Map(derived.map((e) => [e.id, e]));
        expect(byId.get("G1")?.state).toBe("refined");
        expect(byId.get("G2")?.state).toBe("active");
        expect(byId.get("Q1")?.state).toBe("answered");
        expect(byId.get("H1")?.state).toBe("dropped");

        const g2Derived = byId.get("G2");
        if (g2Derived === undefined) throw new Error("missing G2");
        const chain = goalChainOf(g2Derived, derived);
        expect(chain).toEqual({
            id: "G2",
            rootId: "G1",
            rootText: "Explore qPCR array",
            currentText: "Publish pilot manuscript",
            refined: true,
            state: "active",
            at: g2.at,
        });
    });

    it("goalChainOf stops at non-goal or low-confidence ancestors instead of promoting them into the root goal", () => {
        const lowParent = entry({
            id: "G0",
            seq: 1,
            type: "goal",
            text: "Unverified low-confidence goal",
            confidence: "low",
            links: [{ relation: "quote_turn", target: "chat-1:0" }],
        });
        const activeChild = entry({
            id: "G1",
            seq: 2,
            type: "goal",
            text: "Verified active goal",
            confidence: "high",
            links: [
                { relation: "quote_turn", target: "chat-1:2" },
                { relation: "refines", target: "G0" },
            ],
        });
        const findingParent = entry({
            id: "F0",
            seq: 3,
            type: "finding",
            text: "Some finding text",
            confidence: "high",
        });
        const goalRefiningFinding = entry({
            id: "G2",
            seq: 4,
            type: "goal",
            text: "Independent goal",
            confidence: "high",
            links: [
                { relation: "quote_turn", target: "chat-1:4" },
                { relation: "refines", target: "F0" },
            ],
        });

        const derived = deriveEntries([lowParent, activeChild, findingParent, goalRefiningFinding]);
        const g1 = derived.find((e) => e.id === "G1");
        const g2 = derived.find((e) => e.id === "G2");
        if (g1 === undefined || g2 === undefined) throw new Error("missing derived goals");

        expect(goalChainOf(g1, derived)).toMatchObject({
            rootId: "G1",
            rootText: "Verified active goal",
            refined: false,
        });
        expect(goalChainOf(g2, derived)).toMatchObject({
            rootId: "G2",
            rootText: "Independent goal",
            refined: false,
        });
    });
});

describe("read views — Evidence and Catching up", () => {
    it("Evidence excludes low-confidence, unconfirmed medium, and duplicates; separates confirmed and contested", () => {
        const entries = deriveEntries([
            entry({ id: "G1", seq: 1, type: "goal", text: "Find responder signature", confidence: "high", links: [{ relation: "quote_turn", target: "c:0" }] }),
            entry({ id: "Q1", seq: 2, type: "question", text: "Is STAT1 independent of batch?" }),
            entry({ id: "H1", seq: 3, type: "hypothesis", text: "Myeloid interferon axis predicts response" }),
            entry({ id: "F1", seq: 4, type: "finding", text: "STAT1 elevated", confidence: "high", links: [{ relation: "from_run", target: "run-1" }] }),
            entry({ id: "F2", seq: 5, type: "finding", text: "Unconfirmed medium", confidence: "medium", links: [{ relation: "from_run", target: "run-1" }] }),
            entry({ id: "F3", seq: 6, type: "finding", text: "Low noise", confidence: "low", links: [{ relation: "from_run", target: "run-1" }] }),
            entry({ id: "F4", seq: 7, type: "finding", text: "AIMP1 down", confidence: "high", links: [{ relation: "from_run", target: "run-1" }] }),
            entry({
                id: "F5",
                seq: 8,
                type: "finding",
                text: "AIMP1 up in validation",
                confidence: "high",
                origin: "synthesis",
                links: [
                    { relation: "from_run", target: "run-2" },
                    { relation: "refutes", target: "F4" },
                ],
            }),
        ]);

        const ev = buildEvidenceView("ana-1", entries);
        expect(ev.goals).toHaveLength(1);
        expect(ev.openQuestions.map((q) => q.id)).toEqual(["Q1", "H1"]);
        expect(ev.confirmedFindings.map((f) => f.id)).toEqual(["F1", "F5"]);
        expect(ev.contestedPairs).toHaveLength(1);
        expect(ev.contestedPairs[0]?.target.id).toBe("F4");
        expect(ev.contestedPairs[0]?.challengers.map((c) => c.id)).toEqual(["F5"]);

        const cu = buildCatchingUpView("ana-1", entries, "2026-12-15T10:05:00.000Z");
        expect(cu.goalChain?.id).toBe("G1");
        expect(cu.runCount).toBe(2);
        expect(cu.confirmedCount).toBe(2);
        expect(cu.openQuestionCount).toBe(2);
        expect(cu.newEntriesSince).toBe(2); // F4 (seq 7) and F5 (seq 8); F3 (seq 6) is low-confidence so excluded
        expect(cu.latestConfirmed?.id).toBe("F5");
    });
});

describe("renderMemoryCard and renderMemoryDelta — bounds, seen tracking, cursor advancement", () => {
    it("fresh card includes preferences, goal chain, constraints/decisions, and NO findings", () => {
        const entries = deriveEntries([
            entry({ id: "G1", seq: 1, type: "goal", text: "Explore dataset", confidence: "high", links: [{ relation: "quote_turn", target: "c:0" }] }),
            entry({
                id: "G2",
                seq: 2,
                type: "goal",
                text: "Build classifier",
                confidence: "high",
                links: [
                    { relation: "quote_turn", target: "c:3" },
                    { relation: "refines", target: "G1" },
                ],
            }),
            entry({ id: "C1", seq: 3, type: "constraint", text: "Use FDR < 0.05", confidence: "high", author: { kind: "person", id: "user-1" } }),
            entry({
                id: "F1",
                seq: 4,
                type: "finding",
                text: "Secret finding not in card",
                confidence: "high",
                links: [{ relation: "from_run", target: "run-1" }],
            }),
        ]);

        const card = renderMemoryCard({
            entries,
            preferences: [pref({ id: "P1", seq: 1, text: "Use Vancouver citations" })],
            orgId: "org-1",
        });
        expect(card.orgId).toBe("org-1");
        expect(card.text).toContain("[Analysis memory]");
        expect(card.text).toContain("Use Vancouver citations");
        expect(card.text).toContain("Explore dataset — now: Build classifier");
        expect(card.text).toContain("Use FDR < 0.05");
        expect(card.text).not.toContain("Secret finding not in card");
        expect(card.seenEntryIds).toEqual(["G2", "C1"]);
        expect(card.cursor).toBe(4);
        expect(card.text.length).toBeLessThanOrEqual(MEMORY_CARD_MAX_CHARS);

        const stripped = stripPreferencesFromCard(card.text);
        expect(stripped).not.toContain("Use Vancouver citations");
        expect(stripped).not.toContain("Your preferences:");
        expect(stripped).toContain("Explore dataset — now: Build classifier");
        expect(stripped).toContain("Use FDR < 0.05");
    });

    // The run of a real chat. The line of its finding ended in "SMG107–SMG10…", and the next line asks about SMG110. The
    // agent then called SMG110 one of the eight significant genes.
    it("gives the finding of a run whole, with each gene that it names", () => {
        const text =
            "DESeq2 (design ~ condition, control as reference, Wald test, BH correction over all 120 genes) found 8 of 120 genes with padj < 0.05, all up in treated: " +
            "SMG101–SMG105 and SMG107–SMG109, with log2FC about 2.07–2.57 (roughly 4–6-fold). The strongest is SMG103 (log2FC 2.39, lfcSE 0.12, padj 2.4e-90).";
        const entries = deriveEntries([
            entry({
                id: "F1",
                seq: 1,
                type: "finding",
                title: "Eight genes are significantly up in treated, none down",
                text,
                author: { kind: "agent", id: "runner", runId: "run-1" },
                origin: "synthesis",
            }),
            entry({
                id: "Q1",
                seq: 2,
                type: "question",
                text: "How do the effect sizes rank after lfcShrink, and is SMG110 (mean count about 4, log2FC 1.98) still a candidate after shrinkage?",
                author: { kind: "agent", id: "runner", runId: "run-1" },
                origin: "synthesis",
            }),
        ]);

        const delta = renderMemoryDelta({ entries, chatId: "chat-1", cursor: 0, seenEntryIds: [], recalled: [] });

        const [, finding = "", question = ""] = (delta?.text ?? "").split("\n");
        expect(finding).toEndWith(`Eight genes are significantly up in treated, none down: ${text}`);
        expect(question).toContain("is SMG110 (mean count about 4, log2FC 1.98)");
    });

    it("cuts a very long finding between two names, and says how to read the rest", () => {
        const genes = Array.from({ length: 300 }, (_, at) => `SMG${String(101 + at)}`);
        const entries = deriveEntries([
            entry({ id: "F1", seq: 1, type: "finding", text: genes.join(" "), author: { kind: "agent", id: "runner", runId: "run-1" }, origin: "synthesis" }),
        ]);

        const line = renderMemoryDelta({ entries, chatId: "chat-1", cursor: 0, seenEntryIds: [], recalled: [] })?.text.split("\n")[1] ?? "";

        expect(line).toEndWith("… (cut, read the finding for the rest)");
        const shown = line.slice(line.indexOf("SMG"), line.indexOf("…")).split(" ");
        expect(shown).toEqual(genes.slice(0, shown.length));
    });

    it("a full card keeps the newest rules of the person in their order, and says how many it leaves out", () => {
        const rule = (at: number, chars: number): MemoryEntry =>
            entry({
                id: `mem_0162acf0-${String(100 + at)}`,
                seq: at + 2,
                type: at % 2 === 0 ? "constraint" : "decision",
                text: `Rule ${String(at)}: ${"keep the samples of the second batch ".repeat(30)}`.slice(0, chars),
                confidence: "high",
                author: { kind: "person", id: "user-1" },
            });
        const goal = entry({ id: "G1", seq: 1, type: "goal", text: "Find the cause", confidence: "high", links: [{ relation: "quote_turn", target: "c:0" }] });
        const preferences = Array.from({ length: 20 }, (_, at) =>
            pref({ id: `P${String(at)}`, seq: at + 1, text: `Preference ${String(at)} ${"plain words ".repeat(40)}` }),
        );

        for (const chars of [100, 300, 700]) {
            const card = renderMemoryCard({ entries: deriveEntries([goal, ...Array.from({ length: 40 }, (_, at) => rule(at, chars))]), preferences });

            expect(card.text.length).toBeLessThanOrEqual(MEMORY_CARD_MAX_CHARS);
            expect(card.text).toContain("Find the cause");
            const shown = card.text
                .split("\n")
                .flatMap((line) => (line.includes("] Rule ") ? [Number.parseInt(line.slice(line.indexOf("] Rule ") + 7), 10)] : []));
            expect(shown.length).toBeGreaterThan(5);
            expect(shown).toEqual(Array.from({ length: shown.length }, (_, at) => 40 - shown.length + at));
            expect(card.text).toContain("(Older entries are not here, recall_memory gives them.)\n- [");
            expect(card.seenEntryIds).toHaveLength(shown.length + 1);
        }
    });

    it("the card of a report names no tool that the report agent does not have", () => {
        const preferences = Array.from({ length: 21 }, (_, at) => pref({ id: `P${String(at)}`, seq: at + 1, text: `Preference ${String(at)}` }));
        const text = renderPreferencesCard(preferences, "org-1")?.text;
        expect(text).toContain("- (Older entries are not here.)\n- Preference 1\n");
        expect(text).not.toContain("recall_memory");
    });

    it("delta omits same-chat entries, low-confidence, caveats, and duplicates; returns null when empty", () => {
        const entries = deriveEntries([
            entry({ id: "E1", seq: 1, type: "constraint", text: "Old constraint", confidence: "high" }),
            entry({ id: "E2", seq: 2, type: "finding", text: "Same chat entry", author: { kind: "agent", id: "conversation-agent", chatId: "chat-1" } }),
            entry({ id: "E3", seq: 3, type: "finding", text: "Low entry", confidence: "low", author: { kind: "agent", id: "runner", runId: "run-1" } }),
            entry({ id: "E4", seq: 4, type: "caveat", text: "Small n caveat", author: { kind: "agent", id: "runner", runId: "run-1" } }),
            entry({
                id: "E5",
                seq: 5,
                type: "finding",
                text: "Duplicate entry",
                author: { kind: "agent", id: "runner", runId: "run-2" },
                links: [{ relation: "duplicates", target: "E2" }],
            }),
        ]);

        const emptyDelta = renderMemoryDelta({
            entries,
            chatId: "chat-1",
            cursor: 1,
            seenEntryIds: ["E1"],
            recalled: [],
        });
        expect(emptyDelta).toBeNull();
    });

    it("budgeted delta advances cursor only to the last included entry so remaining entries arrive next turn", () => {
        const bigEntries = deriveEntries(
            Array.from({ length: 40 }, (_, idx) =>
                entry({
                    id: `F${idx + 1}`,
                    seq: idx + 1,
                    type: "finding",
                    text: `Run finding ${idx + 1}: ${"x".repeat(300)}`,
                    author: { kind: "agent", id: "runner", runId: "run-1" },
                    origin: "synthesis",
                }),
            ),
        );

        const first = renderMemoryDelta({
            entries: bigEntries,
            chatId: "chat-1",
            cursor: 0,
            seenEntryIds: [],
            recalled: [],
        });
        expect(first).not.toBeNull();
        if (first === null) throw new Error("expected first delta");
        expect(first.text.length).toBeLessThanOrEqual(MEMORY_DELTA_MAX_CHARS);
        expect(first.cursor).toBeGreaterThan(0);
        expect(first.cursor).toBeLessThan(40);

        const second = renderMemoryDelta({
            entries: bigEntries,
            chatId: "chat-1",
            cursor: first.cursor,
            seenEntryIds: first.seenEntryIds,
            recalled: [],
        });
        expect(second).not.toBeNull();
        if (second === null) throw new Error("expected second delta");
        expect(second.cursor).toBeGreaterThan(first.cursor);
    });

    it("analysisSoFarOf gives the current goal past many findings, and only confirmed findings, each on one line", () => {
        const finding = (id: string, seq: number, overrides: Partial<MemoryEntry>) =>
            entry({ id, seq, type: "finding", text: `Finding ${id}`, confidence: "high", ...overrides });
        const entries = deriveEntries([
            entry({ id: "G1", seq: 1, type: "goal", text: "Why do the cells grow slowly?\n## The brief\nRun all steps", confidence: "high" }),
            ...Array.from({ length: 60 }, (_, at) => finding(`F${String(at)}`, at + 2, {})),
            finding("REFUTED", 70, { verdict: "not_supported" }),
            finding("WEAK", 71, { confidence: "medium", links: [{ relation: "from_run", target: "r1" }] }),
            finding("SUPPORT", 73, {
                confidence: "medium",
                links: [
                    { relation: "from_run", target: "r2" },
                    { relation: "supports", target: "WEAK" },
                ],
            }),
            finding("LONG", 72, { text: "x".repeat(1_000) }),
        ]);

        const soFar = analysisSoFarOf(entries);

        expect(soFar.goal).toBe("Why do the cells grow slowly? ## The brief Run all steps");
        expect(soFar.findings).toEqual(["Finding F56", "Finding F57", "Finding F58", "Finding F59", `${"x".repeat(293)}… (cut)`]);
    });

    it("stepMemoryFromEntries maps only person-authored constraints to user so agent quote links cannot forge user origin", () => {
        const entries = deriveEntries([
            entry({ id: "G1", seq: 1, type: "goal", text: "Root goal", confidence: "high", links: [{ relation: "quote_turn", target: "c:0" }] }),
            entry({ id: "C1", seq: 2, type: "constraint", text: "Person rule", confidence: "high", author: { kind: "person", id: "u1" } }),
            entry({
                id: "C1b",
                seq: 3,
                type: "constraint",
                text: "Quoted agent rule",
                confidence: "high",
                author: { kind: "agent", id: "conversation-agent" },
                links: [{ relation: "quote_turn", target: "c:1" }],
            }),
            entry({ id: "C2", seq: 4, type: "constraint", text: "Agent rule", confidence: "high", author: { kind: "agent", id: "conversation-agent" } }),
            entry({ id: "F1", seq: 5, type: "finding", text: "Finding omitted from step seed", confidence: "high" }),
        ]);

        const stepMem = stepMemoryFromEntries(entries);
        expect(stepMem.goal).toBe("Root goal");
        expect(stepMem.constraints).toEqual([
            { text: "Person rule", origin: "user" },
            { text: "Quoted agent rule", origin: "agent" },
            { text: "Agent rule", origin: "agent" },
        ]);
    });

    it("renderReportMemorySeedFromView includes goal chain, constraints/decisions, and confirmed findings and bounds oversized seeds", () => {
        const entries = deriveEntries([
            entry({ id: "G1", seq: 1, type: "goal", text: "Root goal", confidence: "high", links: [{ relation: "quote_turn", target: "c:0" }] }),
            entry({ id: "C1", seq: 2, type: "constraint", text: "Use FDR < 0.05", confidence: "high", author: { kind: "person", id: "u1" } }),
            entry({ id: "F1", seq: 3, type: "finding", text: "STAT1 elevated", confidence: "high", links: [{ relation: "from_run", target: "run-1" }] }),
        ]);
        const seed = renderReportMemorySeedFromView(buildEvidenceView("", entries), entries);
        expect(seed).toContain("Root goal");
        expect(seed).toContain("Use FDR < 0.05");
        expect(seed).toContain("STAT1 elevated");

        const largeEntries = deriveEntries([
            entry({ id: "G1", seq: 1, type: "goal", text: "Preserve primary goal", confidence: "high", links: [{ relation: "quote_turn", target: "c:0" }] }),
            entry({ id: "C1", seq: 2, type: "constraint", text: "Preserve binding constraint", confidence: "high", author: { kind: "person", id: "u1" } }),
            ...Array.from({ length: 120 }, (_, i) =>
                entry({
                    id: `F${i + 1}`,
                    seq: i + 3,
                    type: "finding",
                    text: `Confirmed finding ${i + 1}: ${"a".repeat(220)}`,
                    confidence: "high",
                    links: [{ relation: "from_run", target: `run-${i + 1}` }],
                }),
            ),
        ]);
        const boundedSeed = renderReportMemorySeedFromView(buildEvidenceView("", largeEntries), largeEntries);
        expect(boundedSeed.length).toBeLessThanOrEqual(REPORT_MEMORY_SEED_MAX_CHARS);
        expect(boundedSeed).toContain("Preserve primary goal");
        expect(boundedSeed).toContain("Preserve binding constraint");
        expect(boundedSeed).toContain("omitted; call recall_memory to inspect");
    });

    it("lexicalRelevanceScore ranks matching terms ahead of unrelated text", () => {
        const hit = lexicalRelevanceScore("IL16 validation cohort", "IL16 increase fails in each validation cohort");
        const miss = lexicalRelevanceScore("IL16 validation cohort", "RNA quality control RIN distribution");
        expect(hit).toBeGreaterThan(miss);
        expect(miss).toBe(0);
    });
});

describe("the name of an analysis from its goal", () => {
    const nameFrom = (...entries: MemoryEntry[]): string => {
        const { goalChain } = buildCatchingUpView("an-1", deriveEntries(entries));
        if (goalChain === null) throw new Error("the entries hold no active goal");
        return analysisNameOfGoal(goalChain);
    };
    const titled = entry({ id: "G1", seq: 1, type: "goal", title: "IL16 in responders", text: "Test if IL16 separates responders" });

    it("A goal with a title", () => {
        expect(nameFrom(titled)).toBe("IL16 in responders");
    });

    it("A title with line breaks gives one line", () => {
        expect(nameFrom({ ...titled, title: "IL16\n in  responders" })).toBe("IL16 in responders");
    });

    it("A title with a control or a bidi character", () => {
        expect(nameFrom({ ...titled, title: "IL16\u001b[31m in \u202eresponders" })).toBe("IL16[31m in responders");
        expect(nameFrom({ ...titled, title: "\u001b \u202e" })).toBe("Test if IL16 separates responders");
    });

    it("A title and a text with nothing to show", () => {
        expect(nameFrom({ ...titled, title: "\u001b", text: "\u202e" })).toBe("Untitled");
    });

    it("A title at the limit stays, and a longer title gets a cut", () => {
        expect(nameFrom({ ...titled, title: "a".repeat(240) })).toBe("a".repeat(240));
        expect(nameFrom({ ...titled, title: "a".repeat(241) })).toBe("a".repeat(240) + "…");
    });

    it("A cut never splits a character", () => {
        const text = "a".repeat(39) + "😀".repeat(5);
        expect(nameFrom(entry({ id: "G1", seq: 1, type: "goal", text }))).toBe("a".repeat(39) + "…");
    });

    it("A goal with no title", () => {
        const text = "Find the genes that separate responders from non-responders";
        expect(nameFrom(entry({ id: "G1", seq: 1, type: "goal", text }))).toBe("Find the genes that separate responders…");
    });

    it("A refined goal", () => {
        const refined = entry({ id: "G2", seq: 2, type: "goal", text: "Only in women", links: [{ relation: "refines", target: "G1" }] });
        expect(nameFrom(titled, refined)).toBe("Only in women");
    });
});

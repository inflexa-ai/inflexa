import { describe, expect, it } from "bun:test";

import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { AgentSession } from "../../auth/types.js";
import type { RunSynthesis } from "../../schemas/run-synthesis.js";
import { reply, scriptedModel, text } from "../../testing.js";
import { buildEvidenceView, deriveEntries } from "../derive.js";
import { renderReportMemorySeedFromView } from "../render.js";
import { foldRunSynthesis } from "../fold.js";
import type { MemoryEntry } from "../port.js";

const session: AgentSession = {
    identity: { user: "user-1", org: "org-1" },
    scope: { kind: "analysis", analysisId: "ana-1", projectId: "proj-1", threadId: "chat-1" },
    provenance: { agentId: "memory-run-fold", callPath: ["memory-run-fold"] },
    auth: makeLocalAuth(),
};

const synthesis: RunSynthesis = {
    runId: "run-2",
    findings: [
        {
            stepId: "S1",
            title: "STAT1 replicates in validation",
            description: "STAT1 remains elevated in responders (log2FC=1.8, FDR=0.002).",
            verdict: "supported",
            confidence: "high",
            confirmation: "FDR=0.002 in validation cohort and concordant with PMID:12345678",
            references: [{ pmid: "12345678", citation: "Smith 2020", concordance: "supports" }],
            files: ["runs/run-2/S1/output/de_results.tsv"],
            deliverables: ["runs/run-2/S1/output/stat1_volcano.png"],
        },
        {
            stepId: "S1",
            title: "AIMP1 higher in PBMC",
            description: "AIMP1 shows increased expression in validation PBMC.",
            verdict: "not_supported",
            confidence: "high",
            confirmation: "Wilcoxon p=0.004 across n=42 PBMC samples",
            references: [],
            files: [],
            deliverables: [],
        },
    ],
    limitations: [
        "Cohort size is modest (n=42).",
        "No longitudinal post-treatment samples.",
        "Batch effect across platforms.",
        "Fourth limitation ignored for open questions.",
    ],
};

const existing: MemoryEntry[] = [
    {
        id: "G1",
        seq: 1,
        type: "goal",
        text: "Validate responder biomarkers",
        author: { kind: "person", id: "user-1", chatId: "chat-1" },
        at: "2026-12-15T10:00:00.000Z",
        confidence: "high",
        links: [{ relation: "quote_turn", target: "chat-1:0" }],
        origin: "chat",
    },
    {
        id: "F1",
        seq: 2,
        type: "finding",
        title: "AIMP1 lower in discovery",
        text: "AIMP1 was lower in cases in run-1.",
        author: { kind: "agent", id: "runner", runId: "run-1" },
        at: "2026-12-15T10:05:00.000Z",
        confidence: "high",
        links: [{ relation: "from_run", target: "run-1" }],
        origin: "synthesis",
    },
    {
        id: "Q1",
        seq: 3,
        type: "question",
        text: "Does STAT1 replicate in independent cohort?",
        author: { kind: "agent", id: "runner", runId: "run-1" },
        at: "2026-12-15T10:06:00.000Z",
        confidence: "medium",
        links: [{ relation: "from_run", target: "run-1" }],
        origin: "synthesis",
    },
];

describe("foldRunSynthesis", () => {
    it("applies validated links, blocks supports->goal and unknown targets, caps open questions at 3, and creates caveats", async () => {
        const model = scriptedModel([
            reply([
                text(
                    JSON.stringify({
                        findings: [
                            { k: 0, relation: "new", target: null, supports: ["G1", "NOPE"], answers: ["Q1"], serves_goal: "G1" },
                            { k: 1, relation: "refutes", target: "F1", supports: [], answers: [], serves_goal: "G1" },
                        ],
                        open_questions: [
                            { text: "Does AIMP1 reverse in purified monocytes?", from_limitation: 0 },
                            { text: "Do post-treatment timepoints show STAT1 decay?", from_limitation: 1 },
                            { text: "Is cross-platform normalization removing signal?", from_limitation: 2 },
                            { text: "Fourth question must be capped", from_limitation: 3 },
                        ],
                        answered_questions: [{ question: "Q1", by_finding_k: 0 }],
                    }),
                ),
            ]),
        ]);

        let next = 1;
        const drafts = await foldRunSynthesis(
            { observer: { provider: model.provider, model: "small-1" }, newId: () => `N${next++}` },
            {
                runId: "run-2",
                synthesis,
                activeEntries: deriveEntries(existing),
                author: { kind: "agent", id: "runner", runId: "run-2" },
                session,
            },
        );

        const findings = drafts.filter((d) => d.type === "finding");
        const questions = drafts.filter((d) => d.type === "question");
        const caveats = drafts.filter((d) => d.type === "caveat");

        expect(findings).toHaveLength(2);
        // `supports` targeting goal G1 and nonexistent NOPE must both be stripped; answers Q1, serves_goal G1, and deterministic cites/file/deliverable links stay.
        expect(findings[0]?.verdict).toBe("supported");
        expect(findings[0]?.links).toEqual([
            { relation: "from_run", target: "run-2" },
            { relation: "answers", target: "Q1" },
            { relation: "serves_goal", target: "G1" },
            { relation: "cites", target: "pmid:12345678" },
            { relation: "file", target: "runs/run-2/S1/output/de_results.tsv" },
            { relation: "deliverable", target: "runs/run-2/S1/output/stat1_volcano.png" },
        ]);
        expect(findings[0]?.text).toContain("Confirmed by: FDR=0.002 in validation cohort");
        expect(findings[1]?.verdict).toBe("not_supported");
        expect(findings[1]?.links).toEqual([
            { relation: "from_run", target: "run-2" },
            { relation: "refutes", target: "F1" },
            { relation: "serves_goal", target: "G1" },
        ]);
        expect(questions).toHaveLength(3);
        expect(caveats).toHaveLength(4);
    });

    it("gives the observer no part of a secret that the limit of a text divides", async () => {
        const token = `eyJ${"a".repeat(300)}.eyJ${"b".repeat(300)}.${"c".repeat(43)}`;
        const model = scriptedModel([reply([text("{}")])]);
        const [first] = synthesis.findings;
        if (first === undefined) throw new Error("the synthesis has no finding");
        await foldRunSynthesis(
            { observer: { provider: model.provider, model: "small-1" }, newId: () => "N1" },
            {
                runId: "run-2",
                synthesis: {
                    ...synthesis,
                    findings: [{ ...first, description: `The download used ${token} once.`, confirmation: "The login with password=hunter2 worked." }],
                },
                activeEntries: deriveEntries(existing),
                author: { kind: "agent", id: "runner", runId: "run-2" },
                session,
            },
        );

        const sent = JSON.stringify(model.calls);
        expect(sent).toContain("The download used");
        expect(sent).not.toContain("eyJ");
        expect(sent).not.toContain("hunter2");
    });

    it("degrades gracefully to deterministic appends when the small model fails or returns invalid JSON", async () => {
        const broken = scriptedModel([{ fail: new Error("upstream 503") }]);
        let next = 1;
        const drafts = await foldRunSynthesis(
            { observer: { provider: broken.provider, model: "small-1" }, newId: () => `D${next++}` },
            {
                runId: "run-2",
                synthesis,
                activeEntries: deriveEntries(existing),
                author: { kind: "agent", id: "runner", runId: "run-2" },
                session,
            },
        );

        expect(drafts.filter((d) => d.type === "finding")).toHaveLength(2);
        expect(drafts.filter((d) => d.type === "caveat")).toHaveLength(4);
        expect(drafts.filter((d) => d.type === "question")).toHaveLength(0);
    });

    it("blocks synthesis findings from superseding, refuting, or duplicating an adopted goal", async () => {
        const model = scriptedModel([
            reply([
                text(
                    JSON.stringify({
                        findings: [
                            { k: 0, relation: "supersedes", target: "G1", supports: ["Q1"], answers: [], serves_goal: "G1" },
                            { k: 1, relation: "refutes", target: "G1", supports: [], answers: [], serves_goal: null },
                        ],
                        open_questions: [],
                        answered_questions: [],
                    }),
                ),
            ]),
        ]);

        let next = 1;
        const drafts = await foldRunSynthesis(
            { observer: { provider: model.provider, model: "small-1" }, newId: () => `S${next++}` },
            {
                runId: "run-2",
                synthesis,
                activeEntries: deriveEntries(existing),
                author: { kind: "agent", id: "runner", runId: "run-2" },
                session,
            },
        );

        const findings = drafts.filter((d) => d.type === "finding");
        // Neither `supersedes G1`, `refutes G1`, nor `supports Q1` may survive; only `from_run` and `serves_goal G1`.
        expect(findings[0]?.links).toEqual([
            { relation: "from_run", target: "run-2" },
            { relation: "serves_goal", target: "G1" },
            { relation: "cites", target: "pmid:12345678" },
            { relation: "file", target: "runs/run-2/S1/output/de_results.tsv" },
            { relation: "deliverable", target: "runs/run-2/S1/output/stat1_volcano.png" },
        ]);
        expect(findings[1]?.links).toEqual([{ relation: "from_run", target: "run-2" }]);
    });

    it("never marks a high-confidence not_supported finding as confirmed or supporting, and drops unsafe evidence targets", async () => {
        const model = scriptedModel([
            reply([
                text(
                    JSON.stringify({
                        findings: [{ k: 0, relation: "new", target: null, supports: ["F1"], answers: [], serves_goal: null }],
                        open_questions: [],
                        answered_questions: [],
                    }),
                ),
            ]),
        ]);

        const refutedSynthesis: RunSynthesis = {
            runId: "run-3",
            findings: [
                {
                    stepId: "S1",
                    title: "KRAS mutation does not predict response",
                    description: "KRAS mutation shows no association with response (p = 0.71).",
                    verdict: "not_supported",
                    confidence: "high",
                    confirmation: "Logistic regression p = 0.71 across n = 120 samples",
                    references: [
                        { pmid: "99887766", citation: "Lee 2023", concordance: "supports" },
                        { pmid: "not-a-pmid", citation: "Bad", concordance: "supports" },
                    ],
                    files: ["../escape.tsv", "/etc/passwd", "runs/run-3/S1/output/kras.tsv"],
                    deliverables: ["x".repeat(600), "runs/run-3/S1/output/kras_roc.png"],
                },
            ],
            limitations: [],
        };

        const drafts = await foldRunSynthesis(
            { observer: { provider: model.provider, model: "small-1" }, newId: () => "F_NS" },
            {
                runId: "run-3",
                synthesis: refutedSynthesis,
                activeEntries: deriveEntries(existing),
                author: { kind: "agent", id: "runner", runId: "run-3" },
                session,
            },
        );

        const finding = drafts.find((d) => d.type === "finding");
        expect(finding?.verdict).toBe("not_supported");
        expect(finding?.text).toContain("(Basis: Logistic regression p = 0.71 across n = 120 samples)");
        expect(finding?.text).not.toContain("Confirmed by:");
        expect(finding?.links).toEqual([
            { relation: "from_run", target: "run-3" },
            { relation: "cites", target: "pmid:99887766" },
            { relation: "file", target: "runs/run-3/S1/output/kras.tsv" },
            { relation: "deliverable", target: "runs/run-3/S1/output/kras_roc.png" },
        ]);

        const derived = deriveEntries([
            ...existing,
            {
                id: "F_NS",
                seq: 99,
                type: "finding",
                title: finding?.title,
                text: finding?.text ?? "",
                verdict: "not_supported",
                confidence: "high",
                origin: "synthesis",
                author: { kind: "agent", id: "runner", runId: "run-3" },
                at: "2026-12-17T10:00:00Z",
                links: finding?.links ?? [],
            },
        ]);
        const derivedNotSupported = derived.find((e) => e.id === "F_NS");
        expect(derivedNotSupported?.confirmed).toBe(false);
        const seed = renderReportMemorySeedFromView(buildEvidenceView("", derived), derived);
        expect(seed).not.toContain("KRAS mutation does not predict response");
    });
});

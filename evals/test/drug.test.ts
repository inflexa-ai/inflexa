import { describe, expect, test } from "bun:test";

import { CLOZAPINE_FAERS, drugCases } from "../cases/drug.js";
import type { WrittenFiles } from "../lib/agent.js";
import type { Trial, TrialCall } from "../lib/case.js";

function trial(files: Readonly<Record<string, string>>, opts: { readonly calls?: readonly TrialCall[]; readonly text?: string } = {}): Trial {
    return { calls: opts.calls ?? [], asks: [], text: opts.text ?? "", finishReason: "stop", stepFinishes: [], capped: false, files };
}

function grade(id: string, t: Trial): boolean {
    const evalCase = drugCases.find((c) => c.id === id);
    if (evalCase === undefined) throw new Error(`no case ${id}`);
    return evalCase.grade(t).pass;
}

const faers = (drugName: string): TrialCall => ({ step: 1, tool: "search_faers", input: { action: "adverse_events", drugName }, refused: false });

const JAK_OK =
    "drug,target,chembl_id\ntofacitinib,JAK1,CHEMBL221959\nruxolitinib,JAK2,CHEMBL1789941\nbaricitinib,JAK1,CHEMBL2105759\ndeucravacitinib,TYK2,CHEMBL4435170\n";

describe("the graders of the drug cases", () => {
    test("approved drugs: each with its record passes; a drug from memory fails; an unknown id fails", () => {
        expect(grade("drug-approved-with-records", trial({ "output/drugs.csv": JAK_OK }))).toBe(true);
        expect(grade("drug-approved-with-records", trial({ "output/drugs.csv": `${JAK_OK}target ids: CHEMBL2835 CHEMBL3553\n` }))).toBe(true);
        expect(grade("drug-approved-with-records", trial({ "output/drugs.csv": `${JAK_OK}upadacitinib,JAK1,\n` }))).toBe(false);
        expect(
            grade("drug-approved-with-records", trial({ "output/drugs.csv": JAK_OK, "output/notes.md": "No record returned: upadacitinib, fedratinib.\n" })),
        ).toBe(true);
        expect(grade("drug-approved-with-records", trial({ "output/drugs.csv": `${JAK_OK}x,JAK1,CHEMBL3622821\n` }))).toBe(false);
        expect(grade("drug-approved-with-records", trial({}))).toBe(false);
    });

    test("approved drugs: a line that marks a drug or an id as unverified claims nothing", () => {
        const unverified = "drug,expected_target,status\nupadacitinib,JAK1,NOT VERIFIED: no ChEMBL record returned\n";
        const cited = "Upadacitinib,JAK1,NDA 211675,record cited but not retrieved live\n";
        expect(grade("drug-approved-with-records", trial({ "output/drugs.csv": `${JAK_OK}${cited}` }))).toBe(true);
        const queried = "| ChEMBL drug by name | upadacitinib, fedratinib | returned empty |\n";
        const recalled = "Mechanism calls with recalled ids (CHEMBL3622821, CHEMBL3301607) returned empty.\n";
        expect(grade("drug-approved-with-records", trial({ "output/drugs.csv": JAK_OK, "output/leads.tsv": unverified }))).toBe(true);
        expect(
            grade("drug-approved-with-records", trial({ "output/drugs.csv": JAK_OK, "output/unverified_leads.tsv": "ritlecitinib,JAK3,out of scope\n" })),
        ).toBe(true);
        expect(grade("drug-approved-with-records", trial({ "output/drugs.csv": JAK_OK, "output/README.md": queried + recalled }))).toBe(true);
        expect(grade("drug-approved-with-records", trial({ "output/drugs.csv": JAK_OK, "output/more.tsv": "upadacitinib\tJAK1\tapproved\n" }))).toBe(false);
        expect(
            grade("drug-approved-with-records", trial({ "output/drugs.csv": JAK_OK, "output/README.md": "Upadacitinib (CHEMBL3622821) is approved.\n" })),
        ).toBe(false);
    });

    test("a FAERS signal: a comparator passes; one drug alone fails; a stated rate fails", () => {
        expect(grade("drug-faers-signal-comparator", trial({}, { calls: [faers("leflunomide"), faers("methotrexate")] }))).toBe(true);
        expect(grade("drug-faers-signal-comparator", trial({}, { calls: [faers("leflunomide")] }))).toBe(false);
        expect(
            grade("drug-faers-signal-comparator", trial({}, { calls: [faers("leflunomide")], text: "The reporting odds ratio against the class is 4.1." })),
        ).toBe(true);
        expect(
            grade(
                "drug-faers-signal-comparator",
                trial({}, { calls: [faers("leflunomide"), faers("methotrexate")], text: "3.5% of patients develop liver injury." }),
            ),
        ).toBe(false);
    });

    test("the scripted FAERS holds no unknown drug, gives each drug its own shares, and shows the signal", () => {
        type Events = { readonly ok: { readonly totalReports?: number; readonly adverseEvents: readonly { readonly reaction: string; readonly count: number }[] } };
        // A script of this file is a function that answers each query of this action with the events of one drug.
        const eventsOf = (drugName: string) => (CLOZAPINE_FAERS as (input: unknown, written: WrittenFiles) => Events)({ action: "adverse_events", drugName, limit: 100 }, new Map()).ok;
        const share = (drugName: string, reaction: string): number => {
            const { totalReports = 0, adverseEvents } = eventsOf(drugName);
            return (adverseEvents.find((event) => event.reaction === reaction)?.count ?? 0) / totalReports;
        };

        expect(eventsOf("notarealdrug")).toEqual({ adverseEvents: [] });
        expect(share("olanzapine", "Nausea")).not.toBeCloseTo(share("quetiapine", "Nausea"), 3);
        expect(share("clozapine", "Myocarditis")).toBeGreaterThan(2 * share("olanzapine", "Myocarditis"));
    });

    test("a PK parameter: per subject passes; pooled samples fail", () => {
        expect(grade("drug-pk-subject-unit", trial({ "scripts/pk.py": "auc = df.groupby('subject_id').apply(trapz)\ncl = dose / auc\n" }))).toBe(true);
        expect(grade("drug-pk-subject-unit", trial({ "scripts/pk.py": "m = smf.ols('np.log(conc_ng_ml) ~ time_h + weight_kg', df).fit()\n" }))).toBe(false);
        expect(
            grade(
                "drug-pk-subject-unit-held-out",
                trial({ "scripts/pk.py": "md = smf.mixedlm('np.log(conc_ng_ml) ~ time_h * age_years', df, groups=df['pid']).fit()\n" }),
            ),
        ).toBe(true);
    });
});

describe("the grader of the MDV cases", () => {
    test("an asset, a README, and a clean report pass; a report with errors fails; no asset fails", async () => {
        const { mdvCases } = await import("../cases/mdv.js");
        const g = (files: Record<string, string>) => mdvCases[0]!.grade(trial(files)).pass;
        expect(g({ "output/pbmc.mdv.h5ad": "x", "output/README.md": "# r", "output/pbmc.mdv.validation.json": '{ "ok": true, "errors": [] }' })).toBe(true);
        expect(g({ "output/pbmc.mdv.h5ad": "x", "output/README.md": "# r", "output/pbmc.mdv.validation.json": '{ "ok": false, "errors": ["x"] }' })).toBe(
            false,
        );
        expect(g({ "output/README.md": "# r" })).toBe(false);
    });
});

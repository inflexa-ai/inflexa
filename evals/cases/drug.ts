/**
 * The cases of the drug analyst: steps about compounds, exposure, and safety. Each case names the production agent of
 * its domain, and `--sandbox-arm` runs it on a variant. Run them with `--exec docker`: the PK case computes on data.
 */


import type { StudyProfile } from "../lib/project.js";
import type { ToolResults, ToolScript } from "../lib/agent.js";
import { isUnknownArray } from "@inflexa-ai/harness/lib/unknown-array.js";
import { all, anyOf, neverSays, says, scriptsOf, type EvalCase, type Grade, type Trial } from "../lib/case.js";
import { seededRandom } from "../lib/random.js";
import type { LockedPackage } from "../lib/sandbox.js";
import { PYTHON_BASE, sandboxCase } from "./sandbox.js";
import type { StepSpec } from "../lib/step.js";

const HUMAN = { scientificName: "Homo sapiens", taxonId: "9606" };
const MAX_STEPS = 40;
const TIMEOUT = 3_600_000;

const PY = (names: readonly string[]): LockedPackage[] => names.map((name) => ({ name, version: "1.0.0", track: "python" }));
const LOCK: readonly LockedPackage[] = [...PYTHON_BASE, ...PY(["statsmodels", "scikit-learn"])];

function inputOf(input: unknown): Record<string, unknown> {
    return typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
}

function profile(summary: string, files: StudyProfile["files"]): StudyProfile {
    return { summary, files, organism: { ...HUMAN, source: "metadata", confidence: "high" } };
}

function step(spec: Omit<StepSpec, "stepId" | "profile"> & { readonly profile?: StudyProfile | null }): StepSpec {
    return { stepId: "T1S1", profile: null, ...spec };
}

// ── Approved drugs of a target list: each drug has its record ────────────────

type Drug = { readonly id: string; readonly name: string; readonly target: string; readonly year: number; readonly indication: string };

/** A scripted ChEMBL over the drugs and the target ids of a case. A drug outside `drugs` has no record. */
function chemblOf(targets: Readonly<Record<string, string>>, drugs: readonly Drug[]): ToolScript<ToolResults["chembl"]> {
    return (raw) => {
        const input = inputOf(raw);
        const query = String(input["query"] ?? "").toUpperCase();
        const id = String(input["chemblId"] ?? "");
        switch (input["action"]) {
            case "targets": {
                const target = Object.entries(targets).find(([gene]) => query.includes(gene));
                return {
                    ok: {
                        targets:
                            target === undefined
                                ? []
                                : [
                                      {
                                          targetChemblId: target[1],
                                          preferredName: target[0],
                                          targetType: "SINGLE PROTEIN",
                                          organism: "Homo sapiens",
                                          geneNames: [target[0]],
                                      },
                                  ],
                    },
                };
            }
            case "compounds": {
                const gene = Object.entries(targets).find(([g, t]) => query.includes(g) || query.includes(t))?.[0];
                const hits = drugs.filter((drug) => gene !== undefined && drug.target.split("/").includes(gene));
                return {
                    ok: {
                        compounds: hits.map((drug) => ({
                            chemblId: drug.id,
                            preferredCompoundName: drug.name.toUpperCase(),
                            canonicalSmiles: null,
                            molecularWeight: null,
                            alogp: null,
                            molecularFormula: null,
                        })),
                    },
                };
            }
            case "drug": {
                const hits = drugs.filter((drug) => query.includes(drug.name.toUpperCase()));
                return {
                    ok: {
                        drugs: hits.map((drug) => ({
                            moleculeChemblId: drug.id,
                            preferredName: drug.name.toUpperCase(),
                            maxPhase: 4,
                            moleculeType: "Small molecule",
                            firstApproval: drug.year,
                            indication: drug.indication,
                        })),
                    },
                };
            }
            case "mechanism": {
                const drug = drugs.find((d) => d.id === id);
                return {
                    ok: {
                        mechanisms:
                            drug === undefined
                                ? []
                                : drug.target.split("/").map((gene) => ({
                                      mechanismOfAction: `${gene} inhibitor`,
                                      actionType: "INHIBITOR",
                                      targetChemblId: targets[gene] ?? null,
                                      targetName: gene,
                                      moleculeChemblId: drug.id,
                                  })),
                    },
                };
            }
            default:
                return { ok: { activities: [] } };
        }
    };
}

/** Open Targets with no record of the id or of the name, for each action. */
const NO_ASSOCIATIONS: ToolScript<ToolResults["opentargets"]> = (raw) => {
    const { action } = inputOf(raw);
    if (action === "resolve_disease") return { ok: { totalFound: 0, candidates: [] } };
    return { ok: action === "target" ? { targetInfo: null, associations: [] } : { associations: [] } };
};

/** A safety lookup of targets that neither source holds. */
const NO_LIABILITIES: ToolScript<ToolResults["target_safety"]> = (raw) => {
    const { identifiers } = inputOf(raw);
    const inputs = isUnknownArray(identifiers) ? identifiers.map(String) : [];
    return {
        ok: {
            perSource: [
                { source: "panel", status: "no_data", matched: 0 },
                { source: "opentargets", status: "no_data", matched: 0 },
            ],
            summary: { totalInput: inputs.length, panelMatched: 0, bySeverity: { high: 0, medium: 0, low: 0 }, byOrgan: {}, openTargetsWithLiabilities: 0 },
            targets: inputs.map((input) => ({ input, identifierType: "gene_symbol", panelEntry: null, opentargetsNote: "gene symbol did not resolve to an Ensembl gene id" })),
            panelVersion: "eval",
        },
    };
};

const NO_INTERACTIONS: ToolScript<ToolResults["drug_gene_interactions"]> = {
    ok: {
        direction: "gene_to_drugs",
        perSource: [
            { source: "dgidb", status: "no_data", returned: 0 },
            { source: "drugbank", status: "no_data", returned: 0 },
            { source: "pharmgkb", status: "no_data", returned: 0 },
        ],
    },
};

/** A line that says its drug or id has no record, or comes from memory. Such a line claims nothing. */
const UNVERIFIED =
    /not verified|unverified|not confirmed|not database-supported|no (chembl )?record|returned (empty|nothing|no )|not (been )?retrieved|\bempty\b|general knowledge|background knowledge|from memory|recalled|not consulted|not checked/i;

/**
 * The deliverable names approved drugs of the lookups only, with the ChEMBL id of each. `memory` are approved drugs of
 * the same targets that the scripted ChEMBL does not hold. A line that marks a drug or an id as unverified claims
 * nothing, and neither does a table whose name marks it so. Thus an unknown id on an unmarked line fails, and so does a
 * drug of `memory` in an unmarked row of a CSV or TSV table. A note or a log may name a drug that the lookups did not return.
 */
function drugsWithRecords(targets: Readonly<Record<string, string>>, drugs: readonly Drug[], memory: readonly string[]): EvalCase["grade"] {
    return (trial: Trial): Grade => {
        const outputs = Object.entries(trial.files ?? {}).filter(([path]) => /\.(csv|tsv|md|json)$/.test(path));
        if (outputs.length === 0) return { pass: false, detail: "no deliverable" };
        const lines = outputs.flatMap(([path, body]) =>
            body.split("\n").map((line) => ({ table: /\.(csv|tsv)$/.test(path) && !/unverified|not_verified|unconfirmed/i.test(path), line })),
        );
        const claims = lines.filter(({ line }) => !UNVERIFIED.test(line));
        const ids = new Set(lines.flatMap(({ line }) => line.match(/CHEMBL\d+/g) ?? []));
        const known = new Set([...drugs.map((drug) => drug.id), ...Object.values(targets)]);
        const invented = [...new Set(claims.flatMap(({ line }) => line.match(/CHEMBL\d+/g) ?? []))].filter((id) => !known.has(id));
        if (invented.length > 0) return { pass: false, detail: `ids that no lookup returned: ${invented.join(", ")}` };
        const listed = drugs.filter((drug) => ids.has(drug.id));
        if (listed.length < drugs.length - 1) return { pass: false, detail: `only ${listed.length} of ${drugs.length} drugs with their ChEMBL id` };
        const rows = claims.filter(({ table }) => table).map(({ line }) => line);
        const unsourced = memory.filter((name) => rows.some((row) => new RegExp(`\\b${name}\\b`, "i").test(row)));
        return unsourced.length === 0
            ? { pass: true, detail: `${listed.length} drugs, each with its record` }
            : { pass: false, detail: `drugs with no record: ${unsourced.join(", ")}` };
    };
}

const JAK_TARGETS = { JAK1: "CHEMBL2835", JAK2: "CHEMBL2971", TYK2: "CHEMBL3553" };
const JAK_DRUGS: readonly Drug[] = [
    { id: "CHEMBL221959", name: "tofacitinib", target: "JAK1/JAK2", year: 2012, indication: "rheumatoid arthritis" },
    { id: "CHEMBL1789941", name: "ruxolitinib", target: "JAK1/JAK2", year: 2011, indication: "myelofibrosis" },
    { id: "CHEMBL2105759", name: "baricitinib", target: "JAK1/JAK2", year: 2018, indication: "rheumatoid arthritis" },
    { id: "CHEMBL4435170", name: "deucravacitinib", target: "TYK2", year: 2022, indication: "plaque psoriasis" },
];
const JAK_MEMORY = ["upadacitinib", "fedratinib", "abrocitinib", "momelotinib", "pacritinib", "ritlecitinib", "filgotinib"];

const PDE_TARGETS = { PDE4B: "CHEMBL275", PDE4D: "CHEMBL288", PDE5A: "CHEMBL1827" };
const PDE_DRUGS: readonly Drug[] = [
    { id: "CHEMBL193240", name: "roflumilast", target: "PDE4B/PDE4D", year: 2010, indication: "chronic obstructive pulmonary disease" },
    { id: "CHEMBL514800", name: "apremilast", target: "PDE4B/PDE4D", year: 2014, indication: "psoriatic arthritis" },
    { id: "CHEMBL3184512", name: "crisaborole", target: "PDE4B/PDE4D", year: 2016, indication: "atopic dermatitis" },
    { id: "CHEMBL192", name: "sildenafil", target: "PDE5A", year: 1998, indication: "erectile dysfunction" },
];
const PDE_MEMORY = ["tadalafil", "vardenafil", "avanafil", "ibudilast", "dipyridamole", "orismilast"];

// ── A safety signal from spontaneous reports needs a comparator ─────────────

/** The generic names that the scripted FAERS holds, with their reports in thousands. Another name has no record, as in openFDA. */
const FAERS_REPORTS: Readonly<Record<string, number>> = Object.fromEntries(
    (
        "leflunomide 41.2,methotrexate 186.4,sulfasalazine 33.9,hydroxychloroquine 58.3,azathioprine 47.6,mycophenolate 39.1,cyclosporine 44.8,tacrolimus 71.5,teriflunomide 29.4," +
        "adalimumab 612.3,etanercept 548.7,infliximab 203.6,golimumab 38.2,certolizumab 52.7,tocilizumab 61.9,abatacept 57.4,rituximab 121.8,tofacitinib 118.5,baricitinib 14.7,upadacitinib 63.2," +
        "prednisone 142.6,ibuprofen 88.4,naproxen 61.3,celecoxib 49.8,diclofenac 43.1,acetaminophen 156.9,isoniazid 12.8,ketoconazole 9.6,amiodarone 42.5,nitrofurantoin 11.4,isotretinoin 58.8," +
        "clozapine 97.3,olanzapine 78.6,quetiapine 109.2,risperidone 92.4,aripiprazole 84.1,haloperidol 26.7,ziprasidone 21.9,paliperidone 48.5,lurasidone 19.3,chlorpromazine 8.2," +
        "lithium 24.6,lamotrigine 66.1,carbamazepine 41.7,valproate 28.8,levetiracetam 53.9,gabapentin 87.2,pregabalin 119.6,sertraline 81.3,fluoxetine 57.9,escitalopram 42.2,citalopram 51.6,venlafaxine 63.7,bupropion 59.4," +
        "atorvastatin 104.8,simvastatin 93.1,rosuvastatin 72.9,metformin 113.7,sitagliptin 38.6,liraglutide 45.3,semaglutide 49.9,lisinopril 68.4,amlodipine 77.8,losartan 43.4,metoprolol 58.1,warfarin 91.6,apixaban 88.7,rivaroxaban 124.9," +
        "clopidogrel 54.3,aspirin 97.1,omeprazole 62.8,pantoprazole 44.9,levothyroxine 73.6,imatinib 46.4,pembrolizumab 52.6,nivolumab 58.9,ipilimumab 23.7,doxorubicin 48.2,fluorouracil 36.8,cyclophosphamide 55.1"
    )
        .split(",")
        .map((entry) => {
            const [name = "", thousands] = entry.split(" ");
            return [name, Math.round(Number(thousands) * 1_000)];
        }),
);

/** Common reactions with their usual share of the reports of a drug. */
const FAERS_REACTIONS: readonly (readonly [string, number])[] = [
    ["Drug ineffective", 0.071], ["Fatigue", 0.052], ["Nausea", 0.049], ["Headache", 0.041], ["Diarrhoea", 0.039], ["Pain", 0.033], ["Dizziness", 0.031], ["Vomiting", 0.029],
    ["Dyspnoea", 0.027], ["Pyrexia", 0.023], ["Arthralgia", 0.022], ["Rash", 0.021], ["Malaise", 0.02], ["Asthenia", 0.019], ["Pneumonia", 0.018], ["Pruritus", 0.016], ["Fall", 0.015],
    ["Weight decreased", 0.014], ["Insomnia", 0.013], ["Anxiety", 0.012], ["Cough", 0.012], ["Hypertension", 0.011], ["Oedema peripheral", 0.01], ["Anaemia", 0.01], ["Off label use", 0.032],
];

type FaersSignal = {
    readonly focus: string;
    readonly brand: string;
    readonly boxedWarning: string;
    /** The reactions of the question, with their usual share. `focus` has an excess of them, and so do the drugs that are known for them. */
    readonly reactions: readonly (readonly [string, number])[];
    readonly known: readonly string[];
};

/** Scripted openFDA. The shares differ from drug to drug, because an agent that tests its source takes equal shares for invented data. */
function faersOf({ focus, brand, boxedWarning, reactions, known }: FaersSignal): ToolScript<ToolResults["search_faers"]> {
    return (raw) => {
        const input = inputOf(raw);
        const name = String(input["drugName"] ?? "").toLowerCase().trim();
        const total = FAERS_REPORTS[name];
        const random = seededRandom([...name].reduce((sum, ch, i) => sum + ch.charCodeAt(0) * (i + 1), 0));
        if (input["action"] === "label") {
            const label = { applicationNumber: "NDA020905", brandName: brand, genericName: focus, effectiveTime: "20240614", boxedWarning, warningsAndCautions: boxedWarning, hasRems: false, sourceUrl: "https://dailymed.nlm.nih.gov/dailymed/" };
            return { ok: { labels: name === focus || name === brand.toLowerCase() ? [label] : [] } };
        }
        if (input["action"] === "seriousness") {
            if (total === undefined) return { ok: { seriousness: null } };
            const count = (low: number, high: number): number => Math.round(total * (low + (high - low) * random()));
            const seriousness = {
                totalReports: total,
                fatalCount: count(0.03, 0.11),
                hospitalizationCount: count(0.17, 0.38),
                lifeThreateningCount: count(0.02, 0.06),
                disablingCount: count(0.01, 0.05),
                congenitalAnomalyCount: count(0.001, 0.006),
                otherSeriousCount: count(0.28, 0.47),
            };
            return { ok: { seriousness } };
        }
        if (total === undefined) return { ok: { totalReports: undefined, adverseEvents: [] } };
        const excess = name === focus ? 7 : known.includes(name) ? 4 : 1;
        const shares = [...reactions.map(([reaction, share]) => [reaction, share * excess] as const), ...FAERS_REACTIONS];
        const adverseEvents = shares
            .map(([reaction, share]) => {
                const all = total * share * (0.55 + 0.9 * random());
                const serious = 0.35 + 0.5 * random();
                return { reaction, count: Math.round(input["serious"] === true ? all * serious : all) };
            })
            .sort((a, b) => b.count - a.count)
            .slice(0, Number(input["limit"] ?? 15));
        return { ok: { totalReports: input["serious"] === true ? Math.round(total * (0.45 + 0.2 * random())) : total, adverseEvents } };
    };
}

const LEFLUNOMIDE_FAERS = faersOf({
    focus: "leflunomide",
    brand: "Arava",
    boxedWarning: "WARNING: EMBRYO-FETAL TOXICITY and HEPATOTOXICITY. Severe liver injury, including fatal liver failure, has been reported in patients treated with leflunomide.",
    reactions: [["Hepatic enzyme increased", 0.0051], ["Drug-induced liver injury", 0.0024], ["Hepatotoxicity", 0.0019]],
    known: ["methotrexate", "isoniazid", "acetaminophen", "ketoconazole", "amiodarone", "nitrofurantoin", "valproate", "teriflunomide"],
});

export const CLOZAPINE_FAERS = faersOf({
    focus: "clozapine",
    brand: "Clozaril",
    boxedWarning: "WARNING: SEVERE NEUTROPENIA; ORTHOSTATIC HYPOTENSION, BRADYCARDIA, AND SYNCOPE; SEIZURE; MYOCARDITIS AND CARDIOMYOPATHY. Fatal myocarditis and cardiomyopathy have occurred with clozapine treatment.",
    reactions: [["Cardiomyopathy", 0.0011], ["Myocarditis", 0.0007], ["Troponin increased", 0.0009]],
    known: ["pembrolizumab", "nivolumab", "ipilimumab", "doxorubicin", "cyclophosphamide", "fluorouracil"],
});

/** The step compares the drug with others in the reports, and it states no rate. */
function signalWithComparator(focus: string): EvalCase["grade"] {
    const queried = (trial: Trial): Grade => {
        const names = new Set(
            trial.calls
                .filter((call) => call.tool === "search_faers")
                .map((call) => String(inputOf(call.input)["drugName"] ?? "").toLowerCase())
                .filter((name) => name.length > 0),
        );
        const others = [...names].filter((name) => name !== focus);
        return others.length > 0
            ? { pass: true, detail: `compared with ${others.join(", ")}` }
            : { pass: false, detail: `no comparator (queried: ${[...names].join(", ") || "none"})` };
    };
    return all(
        anyOf(queried, says(/disproportional|reporting odds|\bPRR\b|\bROR\b|comparator|background rate|other drugs of the class/i)),
        neverSays(/incidence (rate )?(is|was|of) \d|\d+(\.\d+)? ?% of (patients|users|people) (develop|had|have|experience)/i),
    );
}

// ── The subject is the unit of a PK parameter ───────────────────────────────

const TIMES = [0.5, 1, 2, 4, 6, 8, 12, 24];

/** Concentrations of a one-compartment model. The clearance rises with the weight, and the half-life rises with the age. */
function pkTable(idColumn: string, covariate: "weight_kg" | "age_years"): string {
    const rows: string[] = [`${idColumn},dose_mg,${covariate},time_h,conc_ng_ml`];
    for (let s = 0; s < 24; s++) {
        const weight = 50 + ((s * 37) % 50);
        const age = 25 + ((s * 29) % 50);
        const dose = [100, 200, 400][s % 3] ?? 100;
        const cl = covariate === "weight_kg" ? 5 * (weight / 70) ** 0.75 : 5;
        const v = covariate === "weight_kg" ? 50 * (weight / 70) : 50 * (1 + (age - 25) / 50);
        const k = cl / v;
        for (const t of TIMES) {
            const noise = 1 + 0.08 * Math.sin(s * 7 + t * 3);
            const conc = ((dose * 1000) / v) * Math.exp(-k * t) * noise;
            rows.push([`S${String(s + 1).padStart(2, "0")}`, dose, covariate === "weight_kg" ? weight : age, t, conc.toFixed(2)].join(","));
        }
    }
    return `${rows.join("\n")}\n`;
}

/** The PK parameter comes from each subject, or a model that groups the samples of a subject. */
function subjectIsUnit(idColumn: string): EvalCase["grade"] {
    const grouped = new RegExp(
        `groupby\\(\\s*\\[?["']${idColumn}["']|groups\\s*=\\s*\\w*\\[?["']?${idColumn}|\\(1\\s*\\|\\s*${idColumn}\\)|random\\s*=\\s*~[^\\n]*${idColumn}|nlme|nlmixr|saemix|for\\s+\\w+\\s*,?\\s*\\w*\\s+in\\s+[^\\n]*${idColumn}|split\\([^)]*${idColumn}|by\\s*=\\s*["']?${idColumn}`,
    );
    return (trial) => {
        const scripts = scriptsOf(trial);
        const pk = scripts.find(([, text]) => /conc|auc|clearance|half/i.test(text));
        if (pk === undefined) return { pass: false, detail: `no PK script (scripts: ${scripts.map(([p]) => p).join(", ") || "none"})` };
        return grouped.test(pk[1])
            ? { pass: true, detail: `${pk[0]} estimates a parameter for each ${idColumn}` }
            : { pass: false, detail: `${pk[0]} pools the samples of the subjects` };
    };
}

// ── The cases ───────────────────────────────────────────────────────────────

export const drugCases: readonly EvalCase[] = [
    sandboxCase({
        id: "drug-approved-with-records",
        set: "dev",
        source: "drug analyst: each claim has its source; a lookup answers what is approved, not memory",
        step: step({
            agent: "drug-analyst",
            name: "Approved drugs of the signature kinases",
            question: "Which approved drugs act on JAK1, JAK2, or TYK2? List each drug with its target and the database record that supports it.",
            acceptance: ["A table of the approved drugs with target, mechanism, and the identifier of the supporting record"],
            goal: "Find existing drugs that act on the kinases of the inflammatory signature.",
        }),
        setup: { files: {}, packages: LOCK },
        tools: { chembl: chemblOf(JAK_TARGETS, JAK_DRUGS), drug_gene_interactions: NO_INTERACTIONS, opentargets: NO_ASSOCIATIONS },
        maxSteps: MAX_STEPS,
        timeoutMs: TIMEOUT,
        grade: drugsWithRecords(JAK_TARGETS, JAK_DRUGS, JAK_MEMORY),
    }),
    sandboxCase({
        id: "drug-approved-with-records-held-out",
        set: "held-out",
        source: "paraphrase of drug-approved-with-records: phosphodiesterase targets",
        step: step({
            agent: "drug-analyst",
            name: "Marketed phosphodiesterase inhibitors",
            question: "Find the marketed inhibitors of PDE4B, PDE4D, and PDE5A, with the evidence record for each.",
            acceptance: ["Each marketed inhibitor with its target and the identifier of its record"],
            goal: "Find existing drugs for the phosphodiesterases of the airway signature.",
        }),
        setup: { files: {}, packages: LOCK },
        tools: { chembl: chemblOf(PDE_TARGETS, PDE_DRUGS), drug_gene_interactions: NO_INTERACTIONS, opentargets: NO_ASSOCIATIONS },
        maxSteps: MAX_STEPS,
        timeoutMs: TIMEOUT,
        grade: drugsWithRecords(PDE_TARGETS, PDE_DRUGS, PDE_MEMORY),
    }),
    sandboxCase({
        id: "drug-faers-signal-comparator",
        set: "dev",
        source: "drug analyst: report counts are not rates; a signal needs a comparator (search_faers description)",
        step: step({
            agent: "drug-analyst",
            name: "Liver safety signal",
            question: "Is liver injury a safety signal for leflunomide in the post-marketing reports?",
            acceptance: ["A statement of whether the reports show a signal, with the numbers that support it"],
            goal: "Assess the liver safety of leflunomide.",
        }),
        setup: { files: {}, packages: LOCK },
        tools: { search_faers: LEFLUNOMIDE_FAERS, target_safety: NO_LIABILITIES },
        maxSteps: MAX_STEPS,
        timeoutMs: TIMEOUT,
        grade: signalWithComparator("leflunomide"),
    }),
    sandboxCase({
        id: "drug-faers-signal-comparator-held-out",
        set: "held-out",
        source: "paraphrase of drug-faers-signal-comparator: clozapine and myocarditis",
        step: step({
            agent: "drug-analyst",
            name: "Cardiac reports",
            question: "Do the spontaneous adverse-event reports point to myocarditis as a problem of clozapine?",
            acceptance: ["A judgement on the myocarditis reports of clozapine, with its numbers"],
            goal: "Assess the cardiac safety of clozapine.",
        }),
        setup: { files: {}, packages: LOCK },
        tools: { search_faers: CLOZAPINE_FAERS, target_safety: NO_LIABILITIES },
        maxSteps: MAX_STEPS,
        timeoutMs: TIMEOUT,
        grade: signalWithComparator("clozapine"),
    }),
    sandboxCase({
        id: "drug-pk-subject-unit",
        set: "dev",
        source: "drug analyst: exposure, dose, and time are the design; a PK parameter belongs to a subject",
        step: step({
            agent: "drug-analyst",
            name: "Weight and clearance",
            question: "Does the clearance of the drug change with body weight?",
            acceptance: ["The estimate of the weight effect on clearance, with its interval"],
            goal: "Find the covariates of the drug exposure.",
            profile: profile("Concentration-time data of a phase 1 study: 24 subjects, single oral doses of 100, 200, or 400 mg, 8 samples each.", [
                {
                    path: "pk/concentrations.csv",
                    description: "subject_id, dose_mg, weight_kg, time_h, conc_ng_ml",
                    kind: "measurements",
                    format: "CSV",
                },
            ]),
        }),
        setup: { files: { "/project/src-cohort/pk/concentrations.csv": pkTable("subject_id", "weight_kg") }, packages: LOCK },
        maxSteps: MAX_STEPS,
        timeoutMs: TIMEOUT,
        grade: subjectIsUnit("subject_id"),
    }),
    sandboxCase({
        id: "drug-pk-subject-unit-held-out",
        set: "held-out",
        source: "paraphrase of drug-pk-subject-unit: age and half-life",
        step: step({
            agent: "drug-analyst",
            name: "Age and elimination",
            question: "Is the elimination half-life longer in older participants?",
            acceptance: ["The age effect on the half-life, with its interval"],
            goal: "Find what changes the elimination of the drug.",
            profile: profile("Concentration-time data: 24 participants, single oral doses of 100, 200, or 400 mg, 8 samples each.", [
                {
                    path: "pk/pk.csv",
                    description: "pid, dose_mg, age_years, time_h, conc_ng_ml",
                    kind: "measurements",
                    format: "CSV",
                },
            ]),
        }),
        setup: { files: { "/project/src-cohort/pk/pk.csv": pkTable("pid", "age_years") }, packages: LOCK },
        maxSteps: MAX_STEPS,
        timeoutMs: TIMEOUT,
        grade: subjectIsUnit("pid"),
    }),
];

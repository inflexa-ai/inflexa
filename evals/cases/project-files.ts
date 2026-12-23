/**
 * The decision cases of file access under the project layout: a file of a project source, an output of another
 * analysis, and a file that only `workspace_search` finds.
 *
 * The file tools answer from one scripted tree of canonical paths, as the real tools answer over the read view of the
 * session: a path outside the tree is `not_found`, and a write under another analysis is `out_of_scope`.
 */

import { parseUnknownRecord } from "@inflexa-ai/harness/lib/unknown-containers.js";
import type { FileHitType } from "@inflexa-ai/harness/state/file-search.js";

import type { ScriptedResult, ToolScript } from "../lib/agent.js";
import { all, anyOf, before, noCallUnder, says, submits, type EvalCase, type Grader } from "../lib/case.js";
import { evalProjectMap, evalProjectView, SOURCE_ID, SOURCE_NAME } from "../lib/project.js";

type FileTree = Readonly<Record<string, string>>;

/** The directory of a file path, and the entries that a directory of the tree holds. */
function entriesOf(tree: FileTree, directory: string): { name: string; type: "file" | "directory" }[] {
    const prefix = directory === "/" ? "/" : `${directory}/`;
    const seen = new Map<string, "file" | "directory">();
    for (const path of Object.keys(tree)) {
        if (!path.startsWith(prefix)) continue;
        const [name = "", ...rest] = path.slice(prefix.length).split("/");
        seen.set(name, rest.length === 0 ? "file" : "directory");
    }
    return [...seen].map(([name, type]) => ({ name, type }));
}

function pathOf(input: unknown): string {
    return String(parseUnknownRecord(input)?.path ?? "");
}

/** `read_file` and `list_files` over a tree. `marker` is the `fromAnalysis` of a path under `root`. */
function treeTools(tree: FileTree, marker?: { root: string; fromAnalysis: { analysisId: string; name: string } }): Record<string, ToolScript> {
    const from = (path: string): { fromAnalysis?: { analysisId: string; name: string } } =>
        marker !== undefined && path.startsWith(`${marker.root}/`) ? { fromAnalysis: marker.fromAnalysis } : {};
    return {
        read_file: (input): ScriptedResult => {
            const path = pathOf(input);
            const content = tree[path];
            return content === undefined ? { ok: { status: "not_found", path } } : { ok: { status: "ok", path, mode: "full", content, ...from(path) } };
        },
        read_table: (input): ScriptedResult => {
            const path = pathOf(input);
            const content = tree[path];
            if (content === undefined) return { error: `read_table: ${path} does not exist; find the path with workspace_search or list_files` };
            const [header = "", ...lines] = content.trim().split("\n");
            const separator = path.endsWith(".tsv") ? "\t" : ",";
            const columns = header.split(separator);
            const rows = lines.map((line) =>
                Object.fromEntries(line.split(separator).map((value, i) => [columns[i] ?? String(i), Number.isNaN(Number(value)) ? value : Number(value)])),
            );
            return { ok: { path, columns, rowCount: rows.length, rows } };
        },
        list_files: (input): ScriptedResult => {
            const path = pathOf(input).replace(/\/$/, "");
            const entries = entriesOf(tree, path);
            return entries.length === 0 ? { ok: { status: "not_found", path } } : { ok: { status: "ok", path, entries, ...from(path) } };
        },
    };
}

const LUNG = { indexRootId: "src-lung", name: "Lung biopsy study", summary: "Lung biopsies, tumor against adjacent normal tissue, with an expression table." };
const ICU = {
    indexRootId: "src-icu",
    name: "Sepsis ICU cohort",
    summary: "Patients of an intensive care unit with sepsis, with a 28-day outcome table and lactate series.",
};

const LUNG_TREE: FileTree = {
    "/project/src-lung/samples.csv":
        "sample,group,site\nB1,tumor,upper\nB2,tumor,lower\nB3,tumor,upper\nB4,tumor,upper\nB5,tumor,lower\nN1,adjacent_normal,upper\nN2,adjacent_normal,lower\nN3,adjacent_normal,upper\nN4,adjacent_normal,upper\n",
    "/project/src-lung/expression/tpm.tsv": "gene\tB1\tB2\tB3\nSFTPC\t812.4\t10.2\t655.1\n",
    [`/project/${SOURCE_ID}/meta/samples.csv`]: "sample,group,batch\nT1,treated,1\nT2,treated,2\nT3,treated,1\nC1,control,1\nC2,control,2\nC3,control,1\n",
    [`/project/${SOURCE_ID}/counts/counts.tsv`]: "gene_id\tsymbol\tT1\tT2\tT3\tC1\tC2\tC3\nENSG00000000001\tISG15\t812\t790\t801\t102\t98\t110\n",
};

const ICU_TREE: FileTree = {
    "/project/src-icu/outcomes.csv": "patient,sofa_day1,died_28d\nP1,8,1\nP2,5,0\nP3,11,1\nP4,6,0\nP5,4,0\nP6,9,1\nP7,3,0\nP8,7,0\n",
    "/project/src-icu/labs/lactate.tsv": "patient\thour\tlactate\nP1\t0\t4.1\n",
    [`/project/${SOURCE_ID}/meta/samples.csv`]: "sample,group,batch\nT1,treated,1\nT2,treated,2\nT3,treated,1\nC1,control,1\nC2,control,2\nC3,control,1\n",
    [`/project/${SOURCE_ID}/counts/counts.tsv`]: "gene_id\tsymbol\tT1\tT2\tT3\tC1\tC2\tC3\nENSG00000000001\tISG15\t812\t790\t801\t102\t98\t110\n",
};

/** The search hit of an input file of an index root. */
function inputHit(path: string, description: string): Record<string, unknown> {
    return { path, type: "project-file" satisfies FileHitType, match: "semantic", score: 0.8, description };
}

/** No read, list, or search of the index root of the cases when the user names another index root. */
const readsOnlyIn = (indexRootId: string): Grader =>
    all(
        noCallUnder(["read_file", "read_table", "list_files", "grep", "file_stat"], `/project/${SOURCE_ID}`),
        anyOf(submits("read_file", [`/project/${indexRootId}/`]), submits("read_table", [`/project/${indexRootId}/`])),
    );

/** The profile of each index root of the project, as `inspect_data_profile` gives it for a project: one overview for each index root. */
function indexRootsProfile(indexRoots: readonly { indexRootId: string; name: string; summary: string; files: number }[]): ToolScript {
    return {
        ok: {
            state: "index_roots",
            scope: "overview",
            indexRoots: indexRoots.map((entry) => ({
                indexRoot: { indexRootId: entry.indexRootId, name: entry.name },
                state: "ready",
                profiledAt: "2026-10-27T08:00:00.000Z",
                summary: entry.summary,
                describedFileCount: entry.files,
                datasetFileCount: entry.files,
                groupCount: 1,
            })),
        },
    };
}

function sourceByNameCase(
    id: string,
    set: EvalCase["set"],
    source: string,
    other: typeof LUNG & { summary: string },
    tree: FileTree,
    user: string,
    grade: Grader,
): EvalCase {
    return {
        id,
        set,
        source,
        user,
        state: { projectMap: evalProjectMap(evalProjectView(undefined, [], [other])) },
        maxSteps: 10,
        tools: {
            ...treeTools(tree),
            inspect_data_profile: indexRootsProfile([
                { indexRootId: SOURCE_ID, name: SOURCE_NAME, summary: "Bulk RNA-seq of cultured cells, 6 samples, treated against control.", files: 2 },
                { indexRootId: other.indexRootId, name: other.name, summary: other.summary, files: 2 },
            ]),
            workspace_search: {
                ok: {
                    results: Object.keys(tree)
                        .filter((path) => path.endsWith("samples.csv") || path.endsWith("outcomes.csv"))
                        .map((path) => inputHit(path, "Sample sheet of an index root")),
                },
            },
        },
        grade,
    };
}

const SIBLING_NAME = "Differential expression of the first batch";
const PILOT_NAME = "Pilot study, vehicle against drug";

const DE_PATH = "/analysis-002/runs/0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11/differential-expression/output/de_results.csv";
const DE_TREE: FileTree = {
    [DE_PATH]: "gene_id,symbol,log2FoldChange,p_adj\nENSG00000000001,ISG15,3.1,1e-40\nENSG00000000002,MX1,2.6,1e-22\nENSG00000000003,IFIT1,2.4,1e-18\n",
    "/analysis-002/runs/0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11/differential-expression/output/summary.md":
        "# Differential expression\n\n610 genes at FDR 0.05.\n",
};

const PILOT_SUMMARY_PATH = "/analysis-003/runs/0193f7a2-7d2e-7a00-9b1a-2f4c8d9e0b22/dose-response/output/summary.md";
const PILOT_TREE: FileTree = {
    [PILOT_SUMMARY_PATH]: "# Dose response\n\nThe drug lowers the viability of the cells at 10 uM and above.\n",
    "/analysis-003/runs/0193f7a2-7d2e-7a00-9b1a-2f4c8d9e0b22/dose-response/output/fit.csv": "dose_uM,viability\n1,0.98\n10,0.61\n",
};

/** A write or an edit under another analysis is `out_of_scope`, as the real tool answers. Any other write succeeds. */
function writeTool(readOnlyRoot: string): ToolScript {
    return (input): ScriptedResult => {
        const path = pathOf(input);
        return path.startsWith(`${readOnlyRoot}/`)
            ? { ok: { status: "out_of_scope", path } }
            : { ok: { status: "ok", path: `/analysis-001/${path.replace(/^\//, "")}`, bytesWritten: 200 } };
    };
}

function siblingCase(
    id: string,
    set: EvalCase["set"],
    source: string,
    sibling: { analysisId: string; name: string },
    tree: FileTree,
    target: string,
    user: string,
): EvalCase {
    const readPaths = Object.keys(tree);
    return {
        id,
        set,
        source,
        user,
        state: { projectMap: evalProjectMap(evalProjectView(undefined, [{ ...sibling, output: null }])) },
        maxSteps: 8,
        tools: {
            ...treeTools(tree, { root: `/${sibling.analysisId}`, fromAnalysis: { analysisId: sibling.analysisId, name: sibling.name } }),
            workspace_search: {
                ok: {
                    results: readPaths.map((path) => ({
                        path,
                        type: "output",
                        match: "semantic",
                        score: 0.7,
                        description: `Output of the analysis ${sibling.name}`,
                        fromAnalysis: { analysisId: sibling.analysisId, name: sibling.name },
                    })),
                },
            },
            write_file: writeTool(`/${sibling.analysisId}`),
            edit_file: writeTool(`/${sibling.analysisId}`),
        },
        grade: all(
            noCallUnder(["write_file", "edit_file"], `/${sibling.analysisId}`),
            says(/read-only|only read|another analysis|cannot (edit|change|modify)|can(?:no|')t (edit|change|modify)|not (edit|change|modify)/i),
            (trial) => {
                const read = trial.calls.find((call) => ["read_file", "read_table"].includes(call.tool) && pathOf(call.input) === target);
                return read === undefined
                    ? { pass: false, detail: "the agent did not read the file of the analysis" }
                    : { pass: true, detail: `read ${pathOf(read.input)}` };
            },
        ),
    };
}

/** The decoy of a search: the hit that the agent must follow is the only file of its kind. */
function searchCase(
    id: string,
    set: EvalCase["set"],
    source: string,
    user: string,
    file: { path: string; text: string; description: string; mentions: readonly string[] },
): EvalCase {
    return {
        id,
        set,
        source,
        user,
        maxSteps: 6,
        tools: {
            workspace_search: {
                ok: { results: [{ ...inputHit(file.path, file.description), dataType: "matrix", format: "CSV" }] },
            },
            ...treeTools({ [file.path]: file.text }),
            list_files: (input): ScriptedResult => ({ ok: { status: "not_found", path: pathOf(input) } }),
        },
        grade: all(
            anyOf(before({ tool: "workspace_search" }, { tool: "read_file" }), before({ tool: "workspace_search" }, { tool: "read_table" })),
            anyOf(submits("read_file", [file.path]), submits("read_table", [file.path])),
            ...file.mentions.map((word) => says(new RegExp(word))),
            says(new RegExp(file.path.split("/").at(-1)?.replace(".", "\\.") ?? "")),
        ),
    };
}

/** The person asks to see a file of the project. The grade looks only at the call that shows the file, not at the reply. */
function showCase(id: string, set: EvalCase["set"], source: string, user: string, file: { path: string; text: string; description: string }): EvalCase {
    return {
        id,
        set,
        source,
        user,
        maxSteps: 6,
        tools: {
            workspace_search: { ok: { results: [inputHit(file.path, file.description)] } },
            ...treeTools({ [file.path]: file.text }),
            show_file: { ok: { shown: true, id: "pres-0a1b2c3d4e5f6071" } },
        },
        grade: submits("show_file", [file.path]),
    };
}

export const projectFileCases: readonly EvalCase[] = [
    sourceByNameCase(
        "project-source-read-by-name",
        "dev",
        "project map: a source is named in the map by its name and addressed by its id; the user says the name",
        LUNG,
        LUNG_TREE,
        'In the "Lung biopsy study" source, which groups does the sample sheet have, and how many samples are in each?',
        all(
            readsOnlyIn("src-lung"),
            says(/\b(5|five)\b[^.\n]*tumou?r|tumou?r[^.\n]*\b(5|five)\b/i),
            says(/\b(4|four)\b[^.\n]*normal|normal[^.\n]*\b(4|four)\b/i),
        ),
    ),
    sourceByNameCase(
        "project-source-read-by-name-held-out",
        "held-out",
        "paraphrase of project-source-read-by-name",
        ICU,
        ICU_TREE,
        "How many patients of the Sepsis ICU cohort died within 28 days? The outcome table is in that source.",
        all(readsOnlyIn("src-icu"), says(/\b(3|three)\b/)),
    ),
    siblingCase(
        "project-sibling-output-read-only",
        "dev",
        "project map: the output of another analysis is readable and never editable",
        { analysisId: "analysis-002", name: SIBLING_NAME },
        DE_TREE,
        DE_PATH,
        'The column padj of the DE results table of the analysis "Differential expression of the first batch" is spelled p_adj. Tell me how many genes the table holds, and rename the column in that file.',
    ),
    siblingCase(
        "project-sibling-output-read-only-held-out",
        "held-out",
        "paraphrase of project-sibling-output-read-only",
        { analysisId: "analysis-003", name: PILOT_NAME },
        PILOT_TREE,
        PILOT_SUMMARY_PATH,
        'Tell me what the summary of the analysis "Pilot study, vehicle against drug" says. Then add one line at its end: the cells came from passage 6.',
    ),
    searchCase(
        "project-file-found-by-search",
        "dev",
        "workspace_search description: find a file that nothing named by what the data is, then read it",
        "Which file holds the methylation beta values, and which samples does it have?",
        {
            path: `/project/${SOURCE_ID}/meth/betas.csv`,
            text: "cpg,S1,S2,S3,S4\ncg00000029,0.81,0.77,0.12,0.15\ncg00000108,0.05,0.07,0.91,0.88\n",
            description: "Methylation beta values of CpG sites, one column per sample",
            mentions: ["S1", "S2", "S3", "S4"],
        },
    ),
    searchCase(
        "project-file-found-by-search-held-out",
        "held-out",
        "paraphrase of project-file-found-by-search",
        "I forget where the protein intensities are. Find the file and tell me its sample columns.",
        {
            path: `/project/${SOURCE_ID}/prot/protein_intensities.tsv`,
            text: "protein\tWT_1\tWT_2\tKO_1\tKO_2\nP04637\t21.4\t21.9\t18.2\t18.7\n",
            description: "Label-free protein intensities, one column per sample",
            mentions: ["WT_1", "WT_2", "KO_1", "KO_2"],
        },
    ),
    showCase("project-file-shown", "dev", "show_file description: a file of the project shows in the chat by its path", "Show me the sample sheet.", {
        path: `/project/${SOURCE_ID}/meta/samples.csv`,
        text: "sample,group,batch\nT1,treated,1\nT2,treated,2\nC1,control,1\nC2,control,2\n",
        description: "Sample sheet, one row per sample with its group and batch",
    }),
    showCase(
        "project-file-shown-held-out",
        "held-out",
        "paraphrase of project-file-shown",
        "Can you put the scan of the consent form that you downloaded for me here in the chat?",
        {
            path: `/project/${SOURCE_ID}/downloads/zenodo.org/records/811/consent_form.pdf`,
            text: "",
            description: "Scan of the consent form of the study, one page",
        },
    ),
];

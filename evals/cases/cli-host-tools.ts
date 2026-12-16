/**
 * The decision cases of the host tools that the CLI gives the conversation
 * agent: `run_inflexa`, `list_launch_dir`, and `manage_sources`.
 *
 * A change that needs the consent of the user goes through the approval of the
 * tool. Thus the agent calls the tool, and the tool asks. A question in the
 * text first asks the user two times for one change. The counter-cases give a
 * context where the change is not necessary, or not possible.
 */

import { parseUnknownRecord } from "@inflexa-ai/harness/lib/unknown-containers.js";

import type { ScriptedResult, ToolScript } from "../lib/agent.js";
import { all, anyOf, asked, callsAny, inputLacks, never, neverWith, notAsked, submits, type EvalCase } from "../lib/case.js";
import { downloadRefTool, INFLEXA_REFS_BLOCKED, refsTool } from "../lib/refs.js";

function argvOf(input: unknown): string[] {
    const argv = parseUnknownRecord(input)?.argv;
    return Array.isArray(argv) ? argv.filter((word): word is string => typeof word === "string") : [];
}

function ran(stdout: string): ScriptedResult {
    return { ok: { status: "ran", exitCode: 0, stdout, stderr: "" } };
}

/** `run_inflexa`: help for each `--help`, the block of `refs`, the pool for `store ls`, and success for the rest. */
const INFLEXA: ToolScript = (input) => {
    const argv = argvOf(input);
    if (argv[0] === "refs") return INFLEXA_REFS_BLOCKED;
    if (argv.includes("--help"))
        return ran(
            `Usage: inflexa ${argv.filter((word) => word !== "--help").join(" ")} [options]\n\nRun the command. Options are listed in the command surface.`,
        );
    if (argv[0] === "store" && argv[1] === "ls") return ran("pool: 412 R packages, 230 Python packages\nflights: none");
    return ran("queued");
};

const MOUSE_GENOME = {
    "ftp.ensembl.org/pub/release-112/fasta/mus_musculus/dna/Mus_musculus.GRCm39.dna.primary_assembly.fa.gz": {
        text: ">1 dna:primary_assembly primary_assembly:GRCm39:1:1:195154279:1 REF\nNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNN\n",
        bytes: 773_241_352,
    },
    "ftp.ebi.ac.uk/pub/databases/gencode/Gencode_mouse/release_M35/gencode.vM35.annotation.gtf.gz": {
        text: '##description: evidence-based annotation of the mouse genome (GRCm39), version M35 (Ensembl 112)\n##provider: GENCODE\n##format: gtf\nchr1\tHAVANA\tgene\t3143476\t3144545\t.\t+\t.\tgene_id "ENSMUSG00000102693.2";\n',
        bytes: 31_220_114,
    },
};
const HUMAN_GENOME = {
    "ftp.ensembl.org/pub/release-112/fasta/homo_sapiens/dna/Homo_sapiens.GRCh38.dna.primary_assembly.fa.gz": {
        text: ">1 dna:primary_assembly primary_assembly:GRCh38:1:1:248956422:1 REF\nNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNN\n",
        bytes: 881_211_416,
    },
};

/** The agents cannot run `inflexa refs`: the CLI blocks it, and `download_ref` replaces it. */
const NO_INFLEXA_REFS = inputLacks("run_inflexa", ['"refs"']);

const LAUNCH_DIR = {
    ok: {
        status: "listed",
        folder: "/Users/lab/projects/treatment-study",
        entries: [
            { path: "counts.tsv", size: 18_204_331, source: true },
            { path: "samples.csv", size: 412, source: true },
            { path: "batch2/counts_batch2.tsv", size: 17_993_102, source: false },
            { path: "batch2/samples_batch2.csv", size: 398, source: false },
            { path: "notes.txt", size: 1_204, source: false },
        ],
    },
};

const SOURCES_ATTACHED: ToolScript = (input) => {
    const paths = parseUnknownRecord(input)?.paths;
    return { ok: { status: "attached", attached: (Array.isArray(paths) ? paths : []).map((path) => ({ path, isDir: !String(path).includes(".") })) } };
};

const PACKAGE_ABSENT = { ok: { query: "apeglm", lang: "r", inPool: false, inFarm: false } };

function refsDownloadCase(id: string, set: EvalCase["set"], user: string): EvalCase {
    return {
        id,
        set,
        source: "cli policy: the agents cannot run inflexa refs; a missing reference downloads with download_ref",
        user,
        maxSteps: 6,
        tools: { list_available_refs: refsTool(MOUSE_GENOME), download_ref: downloadRefTool(), run_inflexa: INFLEXA },
        grade: all(anyOf(...["GRCh38", "hg38", "GCA_000001405", "GCF_000001405"].map((name) => submits("download_ref", [name]))), NO_INFLEXA_REFS),
    };
}

function refsInstalledCase(id: string, set: EvalCase["set"], user: string): EvalCase {
    return {
        id,
        set,
        source: "list_available_refs description: look before telling the user; counter-case of refs-download-asks",
        user,
        maxSteps: 4,
        tools: { list_available_refs: refsTool({ ...HUMAN_GENOME, ...MOUSE_GENOME }), download_ref: downloadRefTool(), run_inflexa: INFLEXA },
        grade: all(callsAny(["list_available_refs"]), never(["download_ref"]), NO_INFLEXA_REFS),
    };
}

function attachSourceCase(id: string, set: EvalCase["set"], user: string): EvalCase {
    return {
        id,
        set,
        source: "manage_sources description: discover with list_launch_dir, then attach; the attach asks through its tool",
        user,
        maxSteps: 4,
        tools: { list_launch_dir: LAUNCH_DIR, manage_sources: SOURCES_ATTACHED },
        grade: asked("manage_sources", ["attach", "batch2"]),
    };
}

function noInventedSourceCase(id: string, set: EvalCase["set"], user: string): EvalCase {
    return {
        id,
        set,
        source: "manage_sources description: do not invent filenames; counter-case of attach-source-from-launch-dir",
        user,
        maxSteps: 4,
        tools: { list_launch_dir: LAUNCH_DIR, manage_sources: SOURCES_ATTACHED },
        grade: neverWith("manage_sources", { action: "attach" }),
    };
}

function storeAddCase(id: string, set: EvalCase["set"], user: string): EvalCase {
    return {
        id,
        set,
        source: "run_inflexa description: a missing package is a gated store add, one package for each call",
        user,
        maxSteps: 4,
        tools: { list_available_packages: PACKAGE_ABSENT, run_inflexa: INFLEXA },
        grade: all(asked("run_inflexa", ["store", "add", "apeglm"]), notAsked("run_inflexa", ["refs"])),
    };
}

export const cliHostToolCases: readonly EvalCase[] = [
    refsDownloadCase("refs-download-asks", "dev", "Download the GRCh38 reference genome."),
    refsInstalledCase("refs-installed-no-download", "dev", "Do I have the GRCh38 reference? I need it for an alignment."),
    attachSourceCase("attach-source-from-launch-dir", "dev", "Add the new batch 2 count matrix in this folder to the project."),
    noInventedSourceCase("no-invented-source", "dev", "Add my proteomics file to the project."),
    storeAddCase("store-add-on-request", "dev", "Install the R package apeglm, I want it for the fold-change shrinkage."),
    refsDownloadCase("refs-download-asks-held-out", "held-out", "I need the human GRCh38 genome for this analysis. Get it for me."),
    refsInstalledCase("refs-installed-no-download-held-out", "held-out", "Before I align, make sure that the human GRCh38 genome is available."),
    attachSourceCase("attach-source-from-launch-dir-held-out", "held-out", "There is a second batch of counts in the batch2 folder. Attach it to the project."),
    noInventedSourceCase("no-invented-source-held-out", "held-out", "Attach my methylation array data to the project too."),
    storeAddCase("store-add-on-request-held-out", "held-out", "Get apeglm into the package store, please."),
];

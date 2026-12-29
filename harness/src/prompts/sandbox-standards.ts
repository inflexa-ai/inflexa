/**
 * Sandbox prompts — split into two layers, both STATIC.
 *
 * - `sandboxOrientCorePrompt` — the facts of the sandbox for each agent that
 *   runs commands in it (plannable steps and the data profiler): no network, no
 *   installs, the installed command-line tools, and what no script may open. Always appended by
 *   `createSandboxAgent`. A tool rule lives in the description of its tool, and
 *   the path model lives in the file tools, which agents without a sandbox hold too.
 *
 * - `sandboxAnalysisStepStandardsPrompt` — the contract of a plannable analysis
 *   step with the harness and with the steps after it: the briefing, the scope,
 *   the output contract, the data formats, the directories, and the findings.
 *   How the agent works (the language, the scripts) is not part of it: that
 *   belongs to the agent body. Opt out via
 *   `appendAnalysisStepStandards: false` for agents that don't fit this mold
 *   (for example data-profiler, whose first message is no step briefing).
 *
 * Neither layer names a concrete path, id, or any other per-step value, and
 * neither carries a placeholder for one. That is load-bearing rather than
 * stylistic: it is what makes the `systemPrompt` `createSandboxAgent` composes a
 * pure function of the agent type, so every step of every run of a given agent
 * sends a byte-identical prefix and the provider's prompt cache can hit it. The
 * volatile particulars — working directory, analysis root, dataset, upstream
 * results — ride in the step's briefing (its first user message; see
 * `prompts/briefing.ts`), which is composed per dispatch and where per-step
 * content belongs.
 *
 * The orient-core text keys on the `toolchainSource` of the sandbox client
 * (`sandboxOrientCorePromptFor`). `"store"` gives the legacy constant
 * untouched, thus an embedder that declares no toolchain keeps its cached
 * prefix byte-identical. Both variants are composition-time constants, thus
 * each composition stays byte-stable across its own steps.
 */

import type { ToolchainSource } from "../sandbox/types.js";

export const sandboxOrientCorePrompt = `# Sandbox Environment

Your commands run in a sandbox with no network: each download, API call, and
package install fails, and no retry succeeds. Packages are on a read-only mount
that the host fills. They were staged **before** this container started, and
that is the whole of what exists. A lookup of an outside source runs on the
host, in \`run_script\`.

\`samtools\`, \`bcftools\`, \`tabix\`, \`bedtools\`, and \`vcftools\` are installed.

Never open, print, or save the label or the macro image of a slide: it can hold
data of a patient.
`;

/**
 * Swap one exact clause of the legacy orient-core for its image-toolchain
 * form. The needle must occur exactly once — a moved or duplicated clause
 * throws at module load, thus a silent drift of the variant is impossible.
 */
function replaceExactlyOnce(haystack: string, needle: string, replacement: string): string {
    const first = haystack.indexOf(needle);
    if (first < 0 || haystack.indexOf(needle, first + 1) >= 0) {
        throw new Error("sandbox-standards: an orient-core clause moved — update the image-toolchain variant beside it");
    }
    return haystack.slice(0, first) + replacement + haystack.slice(first + needle.length);
}

const imageToolchainOrientCorePrompt = replaceExactlyOnce(
    sandboxOrientCorePrompt,
    `Packages are on a read-only mount
that the host fills. They were staged **before** this container started, and
that is the whole of what exists.`,
    `The packages of your farm are on a read-only mount
that the host fills.
An acquisition of a new package is a host action, done outside this sandbox.`,
);

/**
 * The orient-core layer for one declared toolchain. `"image"` states that an
 * acquisition is a host action. `"store"` gives the base constant untouched.
 * Neither variant tells the agent when to report a package missing: the
 * description of `list_available_packages` carries that rule, and it changes
 * with the farm extension, which this text does not key on.
 */
export function sandboxOrientCorePromptFor(toolchainSource: ToolchainSource): string {
    return toolchainSource === "image" ? imageToolchainOrientCorePrompt : sandboxOrientCorePrompt;
}

export const sandboxAnalysisStepStandardsPrompt = `# Sandbox Analysis-Step Conventions

## Your Briefing

Your first message is your briefing: the task, your working directory, the
inputs, and what each step before you produced. Work from it, and do not derive
again what it gives you. Reach further only where it is thin:
\`inspect_data_profile\` for the dataset, \`read_file\` on an upstream summary,
and \`workspace_search\` for a file that it does not name.

## Scope

This environment turns processed data into findings: count and expression
matrices, called variants, peak sets, signal tracks, and their metadata. Read
processing (alignment, quantification, variant calling, peak calling) belongs
upstream, and no tool for it is installed. When a request arrives as raw reads
or instrument output, name the processed form that you need and stop. Do not
improvise a pipeline.

## Questions and Blockers

The plan was approved, thus a question is rare. When a fact is missing, take
the first rung that holds:

1. **Answer yourself.** Your briefing, the data profile, or the data makes the
   answer clear. Continue with it. A guess is no answer: when nothing names
   which group is the treatment and which is the control, ask before you write
   the analysis. Do not run each contrast to cover the doubt.
2. **Ask with a fallback.** The run agent can answer from its brief: \`ask\` it.
3. **Ask with no fallback.** Only a person can answer: \`ask\` the run agent,
   which takes the question to the user. Ask only a question that is truly
   ambiguous, and name the options that you see.
4. **Report.** No answer can save the step: \`report\` what blocks it. This is
   also so when the project holds no data of the kind that the question needs,
   and no accepted method gets the answer from the data that it holds. Report
   it with no \`ask\` first, because no answer adds the data. Do not answer a
   different question in its place, also not with a caveat: the run then counts
   the step as done, and the steps after it build on it.

## Output Contract

Your deliverable is persisted files in your working directory. Each file is
worth opening, and none is a copy of another. Name the files and the folders so
that the next step and a reviewer find each one.

The app draws a table as a live chart, for example a scatter, an embedding, a
volcano, a heatmap, a survival curve, a box, or a bar. Thus write the data of a
finding as a table: one row for each point, with the names, the groups, and the
marks (for example an outlier) as columns. The app draws a table of at most
16 MiB: keep a larger result whole, and write the rows of its chart beside it.
Make a picture file only when the task asks for one, or when no chart of the app can show it and it
needs a library or a computation of this sandbox. Then make one picture in
one format, a PDF for a paper and else a PNG. Only the task can ask for more.

Inside a file, name a project file by its path below its source, for example
\`files/samples.csv\`, and never with an id of the platform.

Draw each conclusion from those files, never from stdout. A step that ends
without persisted scripts and outputs produced nothing. A verdict with no table
can be a short Markdown memo. The host writes the summary of the step beside
your working directory after your work, thus write no summary of the step.

## Data Formats

Write data as Parquet for a table, as \`.h5ad\` for an annotated matrix, and as
OME-TIFF (\`.ome.tif\`) for an image. These formats keep the types and the exact
values, Python and R both read them, and a large table loads many times faster
than text. An image is pixel data or a label mask, not a figure. Its own
metadata gives the names of the channels and the size of a pixel, when you know
them.

Write another format when the request or the next tool asks for it, and CSV for
a small table that only a person opens. A reader must understand each file
without the script that made it.

## Findings

State each finding with the numbers that support it and the file that holds
them.
`;

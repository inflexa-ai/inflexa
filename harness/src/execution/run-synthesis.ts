/**
 * The synthesis of a run: the checks of a submitted synthesis, the PMID record of the lookups, and the disk reads and
 * writes of the synthesis record. The run agent submits the synthesis (`agents/run-agent.ts`), and the checks here
 * refuse what its schema cannot: a step id that no summary holds, a theme that names no finding, a key reference that
 * no finding cites, a PMID that is not numeric or that no lookup of the turn returned, and a method reference that the
 * method sources of its step do not list.
 */

import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import { writeFileWithinRoot } from "../lib/fs-helpers.js";
import { isAllDigits } from "../lib/text.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import { tryFs } from "../lib/fs-result.js";
import { safeParseJsonAs } from "../lib/parse-json.js";

import {
    isSafeEvidencePath,
    MAX_EVIDENCE_PATH_BYTES,
    StoredRunSynthesisSchema,
    type RunSynthesis,
    type SynthesisDraft,
    type SynthesizedFinding,
} from "../schemas/run-synthesis.js";
import type { RunStepMethods } from "./run-methods.js";
import { citationKeyOfSource } from "./step-methods.js";
import type { RunSynthesisPart } from "../contracts/chat-parts.js";
import type { StepSummary } from "../schemas/step-summary.js";
import { isSafeId, runDir, stepRunId, stepSummaryPaths } from "../workspace/paths.js";

import type { ChatDataPart } from "../loop/types.js";
import { readToolResultImages, withToolCallRecord, withToolResultImages, type Tool } from "../tools/define-tool.js";

// ── Types ────────────────────────────────────────────────────────────

export type ValidationIssue = {
    readonly path: string;
    readonly code: "schema" | "semantic";
    readonly message: string;
    readonly hint?: string;
};

/** The facts that the semantic checks read. */
export type SynthesisCheckContext = {
    /** stepIds present in the input summaries — used for reference checks. */
    readonly knownStepIds: ReadonlySet<string>;
    /** Each PMID that a lookup of this run returned. The fold of the lookups fills it on the first run and on each replay. */
    readonly lookedUpPmids: ReadonlySet<string>;
    /** The workspace-relative paths of the files of this run. Each cited file and deliverable must be one of them. */
    readonly knownFiles: ReadonlySet<string>;
};

// ── The PMIDs of the lookups ────────────────────────────────────────

/**
 * The keys under which a lookup gives back its request: `resolve_citation`
 * returns the citation that it was given, normalized. A PMID there came from
 * the model, not from a source.
 */
const ECHO_KEYS = new Set(["input", "normalized", "supplied", "query"]);

/** Each PMID that a lookup result holds under a `pmid` or `pmids` key, outside the echo of the request. */
export function pmidsIn(value: unknown, found: Set<string> = new Set()): Set<string> {
    if (Array.isArray(value)) {
        for (const item of value) pmidsIn(item, found);
        return found;
    }
    const record = parseUnknownRecord(value);
    if (record === undefined) return found;
    for (const [key, child] of Object.entries(record)) {
        if (ECHO_KEYS.has(key)) continue;
        if (key === "pmid" && (typeof child === "string" || typeof child === "number")) {
            if (isAllDigits(String(child))) found.add(String(child));
        } else if (key === "pmids" && Array.isArray(child)) {
            for (const pmid of child) if (typeof pmid === "string" && isAllDigits(pmid)) found.add(pmid);
        } else {
            pmidsIn(child, found);
        }
    }
    return found;
}

const PmidRecordSchema = z.object({ pmids: z.array(z.string()) });

/**
 * A lookup whose ok result records the PMIDs that it holds. The loop folds the
 * record into `seen` after each round, on the first run and on each replay, thus
 * the check of the `submit` of the run agent reads the same set in both.
 */
export function recordingPmids(tool: Tool, seen: Set<string>): Tool {
    if (tool.foldCallRecord !== undefined) throw new Error(`the lookup ${tool.id} keeps its own call record, which the PMID record would replace`);
    return {
        ...tool,
        execute: async (input, ctx) =>
            (await tool.execute(input, ctx)).map((value) => {
                const record = parseUnknownRecord(value);
                if (record === undefined) return value;
                // The parsed record is a copy without the symbol keys of the value, thus the pictures move over by hand.
                const images = readToolResultImages(value);
                const carried = images.length === 0 ? record : withToolResultImages(record, images);
                return withToolCallRecord(carried, { pmids: [...pmidsIn(record)] });
            }),
        foldCallRecord: (record) => {
            const parsed = PmidRecordSchema.safeParse(record);
            if (parsed.success) for (const pmid of parsed.data.pmids) seen.add(pmid);
        },
    };
}

// ── Validation ──────────────────────────────────────────────────────

// ── Semantic checks ─────────────────────────────────────────────────
//
// Each check takes only the fields it reads, never the whole synthesis.
// `semanticCheck` composes them — it is the one definition of "all semantic
// checks, in report order". The input schema of the tool checks the shape
// before them.

function checkFindingStepIds(findings: readonly SynthesizedFinding[], ctx: SynthesisCheckContext): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    for (const [i, f] of findings.entries()) {
        if (!ctx.knownStepIds.has(f.stepId)) {
            issues.push({
                path: `synthesis.findings[${i}].stepId`,
                code: "semantic",
                message: `stepId "${f.stepId}" is not in the input summaries`,
                hint: `Known stepIds: ${Array.from(ctx.knownStepIds).join(", ")}`,
            });
        }
    }
    return issues;
}

function checkFindingPmidFormat(findings: readonly SynthesizedFinding[]): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    for (const [fi, f] of findings.entries()) {
        for (const [ri, r] of f.references.entries()) {
            if (r.pmid.length === 0 || !isAllDigits(r.pmid)) {
                issues.push({
                    path: `synthesis.findings[${fi}].references[${ri}].pmid`,
                    code: "semantic",
                    message: `pmid "${r.pmid}" is not a valid numeric PMID`,
                });
            }
        }
    }
    return issues;
}

function checkPmidsLookedUp(synthesis: SynthesisDraft, lookedUp: ReadonlySet<string>): ValidationIssue[] {
    const cited = synthesis.findings.flatMap((f, fi) =>
        f.references.map((r, ri) => ({ pmid: r.pmid, path: `synthesis.findings[${fi}].references[${ri}].pmid` })),
    );
    return cited
        .filter(({ pmid }) => pmid.length > 0 && isAllDigits(pmid) && !lookedUp.has(pmid))
        .map(({ pmid, path }) => ({
            path,
            code: "semantic" as const,
            message: `pmid "${pmid}" is in no lookup result of this run`,
            hint: "Cite only a PMID that a lookup of this run returned. Look it up, or remove the reference.",
        }));
}

function checkFindingEvidencePaths(findings: readonly SynthesizedFinding[], knownFiles: ReadonlySet<string>): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    for (const [fi, f] of findings.entries()) {
        for (const [kind, paths] of [
            ["files", f.files],
            ["deliverables", f.deliverables],
        ] as const) {
            for (const [pi, rawPath] of paths.entries()) {
                const trimmed = rawPath.trim();
                const issuePath = `synthesis.findings[${fi}].${kind}[${pi}]`;
                if (!isSafeEvidencePath(trimmed)) {
                    issues.push({
                        path: issuePath,
                        code: "semantic",
                        message: `${kind} entry "${rawPath}" is not a valid workspace-relative path within ${MAX_EVIDENCE_PATH_BYTES} bytes`,
                    });
                    continue;
                }
                if (!knownFiles.has(trimmed)) {
                    issues.push({
                        path: issuePath,
                        code: "semantic",
                        message: `${kind} entry "${trimmed}" is no file of this run`,
                        hint: "Reference only workspace-relative paths produced by this run.",
                    });
                }
            }
        }
    }
    return issues;
}

/** Each semantic issue of a synthesis, in the order of the report. The input schema checks the shape before them. */
export function checkSynthesis(synthesis: SynthesisDraft, ctx: SynthesisCheckContext): ValidationIssue[] {
    return [
        ...checkFindingStepIds(synthesis.findings, ctx),
        ...checkFindingPmidFormat(synthesis.findings),
        ...checkPmidsLookedUp(synthesis, ctx.lookedUpPmids),
        ...checkFindingEvidencePaths(synthesis.findings, ctx.knownFiles),
    ];
}

// ── Disk I/O — load summaries + persist synthesis ───────────────────

export type LoadStepSummariesInput = {
    /** Absolute host root of the analysis's workspace tree. */
    readonly workspaceRoot: string;
    readonly runId: string;
    readonly completedSteps: readonly string[];
    readonly agentByStepId?: Readonly<Record<string, string>>;
    /** The steps that a retry reused, each mapped to the run that ran it. Each other step ran in `runId`. */
    readonly reusedStepRunById?: Readonly<Record<string, string>>;
};

/** A summary that a step wrote, with the run that holds it and its workspace-relative path. */
export type LoadedStepSummary = StepSummary & { readonly runId: string; readonly path: string };

/**
 * Read the summary of each completed step: `summary.md` of the step directory, or `output/summary.md` for a step
 * that ran before the work directory existed. Steps with missing or empty summaries are silently dropped — the
 * caller decides what to do when the resulting array is empty.
 */
export async function loadStepSummariesFromDisk(args: LoadStepSummariesInput): Promise<LoadedStepSummary[]> {
    const out: LoadedStepSummary[] = [];
    for (const stepId of args.completedSteps) {
        const runId = stepRunId(args.reusedStepRunById, stepId, args.runId);
        for (const path of stepSummaryPaths(runId, stepId)) {
            let markdown: string;
            try {
                markdown = await readFile(join(args.workspaceRoot, path), "utf8");
            } catch {
                // Missing summary at this path — the next path, or none. Steps that produced no summary do not
                // contribute to synthesis.
                continue;
            }
            if (markdown.trim().length > 0) out.push({ stepId, agentId: args.agentByStepId?.[stepId] ?? "analyst", markdown, runId, path });
            break;
        }
    }
    return out;
}

/** The file name of the synthesis record inside the run directory. */
const SYNTHESIS_FILE = "synthesis.json";

/**
 * The cap of one synthesis read. A synthesis record is small by construction, and the cap bounds the
 * cost of a file that is not. A file over the cap gives no text, because a cut JSON text cannot parse.
 */
const SYNTHESIS_CAP_BYTES = 1024 * 1024;

export type PersistSynthesisInput = {
    /** Absolute host root of the analysis's workspace tree. */
    readonly workspaceRoot: string;
    readonly runId: string;
    readonly synthesis: RunSynthesis;
};

export async function persistSynthesis(args: PersistSynthesisInput): Promise<{ readonly path: string; readonly sizeBytes: number }> {
    // Confine to the run directory, not the whole workspace: synthesis.json sits
    // at runs/{runId}/, above any step's RW mount and never in the hard-linked
    // `data/` inputs.
    const runRoot = join(args.workspaceRoot, runDir(args.runId));
    const path = join(runRoot, SYNTHESIS_FILE);
    const text = JSON.stringify(args.synthesis, null, 2);
    await writeFileWithinRoot(runRoot, path, text);
    return { path, sizeBytes: Buffer.byteLength(text) };
}

export type ReadSynthesisInput = {
    /** Absolute host root of the analysis's workspace tree. */
    readonly workspaceRoot: string;
    readonly runId: string;
};

/**
 * Read the text of a synthesis record under the cap, or give `undefined` when the bytes do not come back.
 *
 * The read takes a bounded byte window, thus a file of any size costs the cap. A run id that can escape
 * the run tree, an absent file, a genuine read fault, and a file over the cap each give `undefined`,
 * because a collection reports no error for one record.
 */
export async function readSynthesisText(args: ReadSynthesisInput): Promise<string | undefined> {
    // The path builder refuses an id that can escape the run tree with a throw. The guard keeps the read on
    // the value channel.
    if (!isSafeId(args.runId)) {
        return undefined;
    }
    const absolute = join(args.workspaceRoot, runDir(args.runId), SYNTHESIS_FILE);
    return tryFs<string | undefined>(
        "runSynthesis.readText",
        async () => {
            const handle = await open(absolute, "r");
            try {
                // The window takes one byte more than the cap. A read that fills it states that the file
                // holds more bytes than the cap admits, thus the two conditions stay apart.
                const buffer = Buffer.alloc(SYNTHESIS_CAP_BYTES + 1);
                // One read of a network-backed file can give fewer bytes than the window holds. Such a
                // short read cuts the text in the middle of the JSON, and the record then parses to no
                // key at all. Thus the loop reads again from the offset that the last read reached, and
                // it stops when the window fills or when a read gives no byte.
                let filled = 0;
                while (filled < buffer.length) {
                    const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
                    if (bytesRead === 0) {
                        break;
                    }
                    filled += bytesRead;
                }
                return filled > SYNTHESIS_CAP_BYTES ? undefined : buffer.subarray(0, filled).toString("utf8");
            } finally {
                await handle.close();
            }
        },
        { path: absolute, onAbsent: () => undefined },
    ).unwrapOr(undefined);
}

/**
 * The validated synthesis record of a run as the flat `data-run-synthesis` part, the shape that the run
 * stream carries for the same record. It gives `null` for each fault of {@link readSynthesisText}, for text
 * that is not JSON, and for JSON that fails {@link RunSynthesisSchema}. The run row stays the authority on
 * whether a synthesis exists, thus the read does not consult it.
 */
export async function readRunSynthesis(args: ReadSynthesisInput): Promise<RunSynthesisPart | null> {
    const text = await readSynthesisText(args);
    if (text === undefined) {
        return null;
    }
    let parsed;
    try {
        parsed = safeParseJsonAs(text, StoredRunSynthesisSchema);
    } catch {
        return null;
    }
    if (!parsed.success) {
        return null;
    }
    return { type: "data-run-synthesis", ...runSynthesisPartFields(args.runId, parsed.data) };
}

// ── Embedding text ──────────────────────────────────────────────────

export function formatSynthesisEmbeddingText(synthesis: RunSynthesis): string {
    return [
        "# Findings",
        ...synthesis.findings.flatMap((f) => [
            `## ${f.title} [${f.verdict}, ${f.confidence}]`,
            f.description,
            `Confirmation: ${f.confirmation}`,
            ...(f.deliverables.length > 0 ? [`Deliverables: ${f.deliverables.join(", ")}`] : []),
            ...(f.files.length > 0 ? [`Files: ${f.files.join(", ")}`] : []),
            ...(f.references.length > 0 ? f.references.map((r) => `- [PMID:${r.pmid}] ${r.citation} (${r.concordance})`) : []),
            "",
        ]),
        "# Limitations",
        ...synthesis.limitations.map((l) => `- ${l}`),
    ].join("\n");
}

// ── Prompt builder ──────────────────────────────────────────────────

/**
 * The method sources of each step, for the method references of the synthesis: the templates with their
 * methods, and each source with its citation key. A step with no keyed source is absent.
 */
export function methodSourcesBlock(methods: readonly RunStepMethods[]): string {
    const blocks: string[] = [];
    // The seed lists the bounded display list of each step. The check reads the full list, thus a key past the bound passes too.
    for (const { stepId, methods: stepMethods } of methods) {
        const sources = stepMethods.sources.flatMap((source) => {
            const key = citationKeyOfSource(source);
            return key === undefined ? [] : [`- \`${key}\`: ${source.title}${source.year === undefined ? "" : ` (${source.year})`}`];
        });
        if (sources.length === 0) continue;
        const templates = stepMethods.templates.map((t) =>
            t.method === undefined
                ? `- Template \`${t.id}@${t.version}\`: ${t.label}`
                : `- Template \`${t.id}@${t.version}\`: method ${t.method.id}, ${t.method.label}`,
        );
        const tail = stepMethods.sourcesOmitted === undefined ? [] : [`- (+${stepMethods.sourcesOmitted} more sources in the claims of the step)`];
        blocks.push([`### ${stepId}`, ...templates, ...sources, ...tail].join("\n"));
    }
    if (blocks.length === 0) return "";
    return [
        "## Method Sources",
        "",
        "The claims of each step in the plan give these sources. A method reference cites one by its key, and it needs no lookup.",
        "",
        blocks.join("\n\n"),
    ].join("\n");
}

// ── Chat data part builders ─────────────────────────────────────────

/**
 * Build the `data-run-synthesis` chat part the parent stream emits when the
 * run agent submits a synthesis. The schema mirrors the harness's contracts
 * `RunSynthesisPart` interface — keep them in lockstep.
 */
export function buildRunSynthesisPart(runId: string, synthesis: RunSynthesis): ChatDataPart {
    return { type: "data-run-synthesis", data: runSynthesisPartFields(runId, synthesis) };
}

/** The flat fields of the `data-run-synthesis` part, shared by the stream part and the stored-record read. */
function runSynthesisPartFields(runId: string, synthesis: RunSynthesis): Omit<RunSynthesisPart, "type"> {
    return {
        id: `synthesis-${runId}`,
        runId,
        findings: synthesis.findings,
        limitations: synthesis.limitations,
    };
}

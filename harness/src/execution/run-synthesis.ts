/**
 * The synthesis of a run: the checks of a submitted synthesis, the PMID record of the lookups, the write of the synthesis
 * record, and the reads of the summaries and the synthesis records of finished work. The run agent submits the synthesis
 * (`agents/run-agent.ts`), and the checks here refuse what its schema cannot: a step id that no summary holds, a theme
 * that names no finding, a key reference that no finding cites, a PMID that is not numeric or that no lookup of the turn
 * returned, and a method reference that the method sources of its step do not list.
 */

import { join } from "node:path";

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import type { AgentSession } from "../auth/types.js";
import { writeFileWithinRoot } from "../lib/fs-helpers.js";
import { isAllDigits } from "../lib/text.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import type { FsError } from "../lib/fs-result.js";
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
import type { ReadAccess } from "../workspace/read-access.js";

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

// ── The files of a run: the summaries of its steps and its synthesis ─

/** Reads the files of a finished step or run from the place where the host keeps them. */
export type FinishedWorkReader = {
    readonly readAccess: ReadAccess;
    /** A session of the analysis that holds the run. */
    readonly session: AgentSession;
};

/** The most bytes that one read takes of a summary or of a synthesis record. The two are small by construction. */
const TEXT_CAP_BYTES = 1024 * 1024;

/** `whole` is false for a text that the cap cut. */
type HeadText = { readonly kind: "ok"; readonly text: string; readonly whole: boolean } | { readonly kind: "absent" } | { readonly kind: "refused" };

/**
 * The text of each path of the own tree, in the order of the paths. `absent`: the file is in no place. `refused`: the host
 * does not serve the path, for example because a link leaves the tree. A read that fails fails the call, thus no caller
 * takes a fault for an absence.
 */
async function readTexts({ readAccess, session }: FinishedWorkReader, paths: readonly string[]): Promise<Result<HeadText[], FsError>> {
    const outcomes = await readAccess.firstBytes(session, paths, TEXT_CAP_BYTES, (bytes, file) => ({
        kind: "ok" as const,
        text: bytes.toString("utf8"),
        whole: file.size <= TEXT_CAP_BYTES,
    }));
    const texts: HeadText[] = [];
    for (const [index, outcome] of outcomes.entries()) {
        switch (outcome.kind) {
            case "ok":
                texts.push(outcome.value);
                break;
            case "not_found":
                texts.push({ kind: "absent" });
                break;
            case "out_of_scope":
                texts.push({ kind: "refused" });
                break;
            case "changed":
                return err({ type: "read_failed", op: "finishedWork.read", path: paths[index], cause: new Error("the file changes now") });
            case "failed":
                return err(outcome.error);
            default: {
                const unhandled: never = outcome;
                throw new Error(`unhandled outcome: ${JSON.stringify(unhandled)}`);
            }
        }
    }
    return ok(texts);
}

export type LoadStepSummariesInput = FinishedWorkReader & {
    readonly runId: string;
    readonly stepIds: readonly string[];
    readonly agentByStepId?: Readonly<Record<string, string>>;
    /** The steps that a retry reused, each mapped to the run that ran it. Each other step ran in `runId`. */
    readonly reusedStepRunById?: Readonly<Record<string, string>>;
};

/** A summary that a step wrote, with the run that holds it and its workspace-relative path. */
export type LoadedStepSummary = StepSummary & { readonly runId: string; readonly path: string };

/** `missing` names each step with no summary, or an empty one. The caller knows which steps completed, thus it decides what that means. */
export type LoadedStepSummaries = { readonly summaries: readonly LoadedStepSummary[]; readonly missing: readonly string[] };

/**
 * Read the summary of each step, in the order of the steps: `summary.md` of the step directory, or `output/summary.md`
 * for a step that ran before the work directory existed.
 */
export async function loadStepSummaries(args: LoadStepSummariesInput): Promise<Result<LoadedStepSummaries, FsError>> {
    const steps = args.stepIds.map((stepId) => {
        const runId = stepRunId(args.reusedStepRunById, stepId, args.runId);
        return { stepId, runId, paths: stepSummaryPaths(runId, stepId) };
    });
    const read = await readTexts(
        args,
        steps.flatMap(({ paths }) => paths),
    );
    return read.map((texts) => {
        const summaries: LoadedStepSummary[] = [];
        const missing: string[] = [];
        let at = 0;
        for (const { stepId, runId, paths } of steps) {
            // A step can put a link at these paths that leaves the tree. The host refuses such a path at each read, thus a
            // refusal is a missing summary and not a failure of the run.
            const found = paths.flatMap((path, index) => {
                const read = texts[at + index];
                return read?.kind === "ok" ? [{ path, text: read.text }] : [];
            })[0];
            at += paths.length;
            if (found === undefined || found.text.trim() === "") missing.push(stepId);
            else summaries.push({ stepId, agentId: args.agentByStepId?.[stepId] ?? "analyst", markdown: found.text, runId, path: found.path });
        }
        return { summaries, missing };
    });
}

/** The file name of the synthesis record inside the run directory. */
const SYNTHESIS_FILE = "synthesis.json";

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

/**
 * The text of the synthesis record of each run, in the order of the runs. `undefined`: the record is in no place, it is
 * over the cap, or the id of the run can escape the run tree. A record that the host refuses fails the call.
 */
export async function readSynthesisTexts(reader: FinishedWorkReader, runIds: readonly string[]): Promise<Result<(string | undefined)[], FsError>> {
    const safe = runIds.filter(isSafeId);
    const paths = safe.map((runId) => `${runDir(runId)}/${SYNTHESIS_FILE}`);
    const read = await readTexts(reader, paths);
    return read.andThen((texts): Result<(string | undefined)[], FsError> => {
        const textOf = new Map<string, string>();
        for (const [index, runId] of safe.entries()) {
            const text = texts[index];
            if (text?.kind === "refused") {
                return err({ type: "read_failed", op: "finishedWork.read", path: paths[index], cause: new Error("the host refuses the file") });
            }
            // A cut JSON text cannot parse.
            if (text?.kind === "ok" && text.whole) textOf.set(runId, text.text);
        }
        return ok(runIds.map((runId) => textOf.get(runId)));
    });
}

/**
 * The validated synthesis record of a run as the flat `data-run-synthesis` part, the shape that the run
 * stream carries for the same record. It gives `null` for a record that {@link readSynthesisTexts} does not
 * give, for text that is not JSON, and for JSON that fails {@link StoredRunSynthesisSchema}. A read that fails is
 * an `err`, thus a caller can read again. The run row stays the authority on whether a synthesis exists, thus the
 * read does not consult it.
 */
export async function readRunSynthesis({
    runId,
    ...reader
}: FinishedWorkReader & { readonly runId: string }): Promise<Result<RunSynthesisPart | null, FsError>> {
    return (await readSynthesisTexts(reader, [runId])).map(([text]) => synthesisPartOf(runId, text));
}

function synthesisPartOf(runId: string, text: string | undefined): RunSynthesisPart | null {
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
    return { type: "data-run-synthesis", ...runSynthesisPartFields(runId, parsed.data) };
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

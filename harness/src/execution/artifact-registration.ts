/**
 * Artifact registration: the items of the files of a step (`cortex_items`), and
 * their registration with an injected provenance-agnostic `ArtifactRegistry`.
 *
 * The harness writes the items first, with the facts of each file, then calls
 * `registry.register(...)` for external provenance and writes the returned
 * external ids back onto the items. Which registry is wired (an external
 * provenance ledger, or none) is a composition-root decision, thus this module
 * never names one.
 */

import { err, ok, type Result } from "neverthrow";
import type { Querier } from "../state/db.js";
import type { AgentSession } from "../auth/types.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { Connectable, DbError } from "../lib/db-result.js";
import { passGate, type GateRefusal } from "../lib/hooks.js";
import type { Logger } from "../lib/logger.js";
import { replaceStepOutputs, setArtifactIds, type OutputOf } from "../state/outputs.js";
import type { ArtifactTemplate } from "../state/schema.js";
import type { FileNotStored } from "../state/step-executions.js";
import { analysisOwnerOf } from "../workspace/item-owner.js";
import { STEP_SUMMARY_FILE } from "../workspace/paths.js";
import { fileFormatOf, readStepColumns, type TableColumns } from "../workspace/table-columns.js";
import { singleLineOf } from "../input-sanitization.js";
import {
    MAX_FILES_NOT_STORED,
    NOT_STORED_ERROR_MAX_CHARS,
    NOT_STORED_PATH_MAX_CHARS,
    type ArtifactRegistry,
    type ArtifactRegistrationInput,
} from "./artifact-registry.js";
import { hashOf, sizeOf, stepEntries, type StepEntry } from "./step-datasets.js";
import { folderShapeOf } from "../input-scan/datasets.js";
import type { ArtifactManifestEntry } from "../schemas/artifact-manifest.js";

export type { ArtifactRegistrationInput } from "./artifact-registry.js";

/** A log can cut or drop a long record, thus one record names only this count of the files that the host did not store. */
const REJECTIONS_PER_RECORD = 100;

/** The files of a step on the disk, as its items stand for them. */
export type StepFiles = {
    readonly entries: readonly StepEntry[];
    /** By the path of an entry. */
    readonly columns: TableColumns;
};

/** What the items of a step stand for. The later stages take it, and read no file of the step again. */
export type RegisteredFiles = StepFiles & {
    /** The files that the host does not hold. They do not fail the step. */
    readonly notStored: readonly FileNotStored[];
};

export type ArtifactRegistrationResult = RegisteredFiles & {
    /** Number of files of the step. */
    localCount: number;
    /** Number of artifacts registered externally and given external IDs. */
    externalRegistered: number;
    /** Number of external registration failures. */
    externalFailed: number;
    /** Per-artifact failure details from the registry (if any). */
    failureDetails: Array<{ path: string; error: string }>;
};

/** Why a registration stopped: the `register` gate refused it, or a write of the items failed. */
export type ArtifactRegistrationFailure =
    | { readonly kind: "refused"; readonly refusal: GateRefusal }
    | { readonly kind: "ledger_failed"; readonly error: DbError };

/** The entries of a manifest whose files are in the directory of the step, and the headers of their tables. */
export async function readStepFiles(stepDir: string, manifest: readonly ArtifactManifestEntry[], logger: Logger): Promise<StepFiles> {
    const entries = await stepEntries(stepDir, manifest);
    const files = entries.flatMap((entry) => (entry.kind === "file" ? [entry.file] : []));
    const read = await readStepColumns(stepDir, [...new Set(files.map(({ path, target }) => target ?? path))], logger);
    const columns = new Map(
        files.flatMap(({ path, target }) => {
            const names = read.get(target ?? path);
            return names === undefined ? [] : [[path, names] as const];
        }),
    );
    return { entries, columns };
}

// ── Registration ─────────────────────────────────────────────────────

/** The step beside its manifest. `notStored`: the files that are no results, because nobody could read or store them. */
export type RegisteredStep = { readonly title: string; readonly dir: string; readonly notStored: readonly FileNotStored[] };

/** The entries by path, the last one for each. Their texts go into the seeds of other agents, thus a file name must not start a line there. */
function cleanNotStored(entries: readonly FileNotStored[]): FileNotStored[] {
    const byPath = new Map(
        entries.map(({ path, error }) => [
            singleLineOf(path, NOT_STORED_PATH_MAX_CHARS),
            { path: singleLineOf(path, NOT_STORED_PATH_MAX_CHARS), error: singleLineOf(error, NOT_STORED_ERROR_MAX_CHARS) },
        ]),
    );
    return [...byPath.values()];
}

/**
 * Register the files of a step (paths under `runs/{runId}/{stepId}/`): write their items, then delegate the external
 * registration to the injected `ArtifactRegistry` and write each external id that it returns onto its item. A dataset is
 * one item, and the registry gets each of its files.
 *
 * The items of the step change in one transaction, before the call of the registry. A registration can run again for
 * one step, thus an item of the step that these files do not give goes. A failed write stops the registration. A refusal
 * of `register` writes no external id: the items keep `artifact_id = NULL`. A header that does not read costs only the
 * columns of its item.
 */
export async function registerStepArtifacts(
    db: Querier & Connectable,
    registry: ArtifactRegistry,
    input: ArtifactRegistrationInput,
    step: RegisteredStep,
    session: AgentSession,
    // A parameter rather than a field on `ArtifactRegistrationInput`: that type is
    // the seam's payload, handed verbatim to `registry.register`, and an
    // embedder's registry has no business receiving the host's logger.
    logger: Logger = createNoopLogger(),
): Promise<Result<ArtifactRegistrationResult, ArtifactRegistrationFailure>> {
    const { runId, stepId, artifacts } = input;
    const owner = analysisOwnerOf(session.scope);
    const log = logger.named("artifact-registration").with({ runId, stepId });

    if (artifacts.length === 0) {
        const notStored = cleanNotStored(step.notStored).slice(0, MAX_FILES_NOT_STORED);
        return ok({ entries: [], columns: new Map(), notStored, localCount: 0, externalRegistered: 0, externalFailed: 0, failureDetails: [] });
    }

    const dbPathPrefix = `runs/${runId}/${stepId}/`;
    // The template of a script that `run_template` wrote, from its provenance record: the facts the row keeps.
    const templateByPath = new Map(
        input.collector.getRecords().flatMap((record) => {
            const render = record.producer.type === "file_tool" ? record.producer.template : undefined;
            if (render === undefined) return [];
            const template: ArtifactTemplate = {
                template: render.template,
                label: render.label,
                method: render.method,
                snapshot: render.snapshot,
                environmentMatch: render.environmentMatch,
            };
            return [[record.outputPath, template] as const];
        }),
    );
    const emptyHash = "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const itemOf = (entry: StepEntry, columns: TableColumns): OutputOf<"step"> => {
        const path = `${dbPathPrefix}${entry.path}`;
        const ofStep = { by: "step", runId, stepId, stepTitle: step.title } as const;
        if (entry.kind === "dataset") {
            const { dataset, members } = entry;
            return {
                ...folderShapeOf({ kind: dataset, members }),
                kind: "dataset",
                members: members.length,
                path,
                sizeBytes: sizeOf(members),
                format: dataset,
                columns: null,
                origin: {
                    ...ofStep,
                    role: "output",
                    hash: hashOf(members),
                    artifactType: "output",
                    template: null,
                    linkTarget: null,
                },
            };
        }
        const artifact = entry.file;
        if (artifact.size === 0 || artifact.hash === emptyHash) {
            log.warn("empty artifact", { path, hash: artifact.hash?.slice(0, 16), size: artifact.size });
        }
        return {
            kind: "file",
            path,
            sizeBytes: artifact.size,
            format: fileFormatOf(artifact.target ?? artifact.path),
            columns: columns.get(artifact.path) ?? null,
            origin: {
                ...ofStep,
                role: artifact.path === STEP_SUMMARY_FILE ? "summary" : "output",
                hash: artifact.hash ?? "",
                artifactType: artifact.type,
                template: templateByPath.get(artifact.path) ?? null,
                linkTarget: artifact.target === undefined ? null : `${dbPathPrefix}${artifact.target}`,
            },
        };
    };
    const { entries, columns } = await readStepFiles(step.dir, artifacts, log);
    const items = entries.map((entry) => itemOf(entry, columns));

    const replaced = await replaceStepOutputs(db, owner, { runId, stepId }, items);
    if (replaced.isErr()) return err({ kind: "ledger_failed", error: replaced.error });
    if (replaced.value.refused > 0) log.warn("files with a path that no item can hold", { refused: replaced.value.refused });

    const itemPaths = new Set(items.map((item) => item.path));
    const localPaths = new Set(artifacts.map((artifact) => `${dbPathPrefix}${artifact.path}`));
    const registered = await passGate("ArtifactRegistry.register", registry.register(input, session));
    if (registered.isErr()) return err({ kind: "refused", refusal: registered.error });
    const result = registered.value;

    const notCounted = cleanNotStored([...step.notStored, ...(result.notCounted ?? [])]);
    for (let first = 0; first < notCounted.length; first += REJECTIONS_PER_RECORD) {
        const rejected = notCounted.slice(first, first + REJECTIONS_PER_RECORD);
        log.warn("registry rejections excluded from the failure count", { rejected, total: notCounted.length });
    }
    const notStored = notCounted.slice(0, MAX_FILES_NOT_STORED);

    // The registry can also return a file that is no output of this step, for example a data input.
    const ofStep = result.registered.filter((reg) => localPaths.has(reg.path));
    const updated = await setArtifactIds(
        db,
        owner.analysisId,
        // A member of a dataset has no item to hold its id.
        ofStep.filter((reg) => itemPaths.has(reg.path)).map((reg) => ({ path: reg.path, artifactId: reg.externalId })),
    );
    if (updated.isErr()) return err({ kind: "ledger_failed", error: updated.error });

    return ok({
        entries,
        columns,
        notStored,
        localCount: artifacts.length,
        externalRegistered: new Set(ofStep.map((reg) => reg.path)).size,
        externalFailed: result.failedCount,
        failureDetails: result.failed,
    });
}

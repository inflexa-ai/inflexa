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
import { allWithConcurrency } from "../lib/async-utils.js";
import { replaceStepItems, setArtifactIds, type ItemOf } from "../state/items.js";
import type { ArtifactTemplate } from "../state/schema.js";
import { analysisOwnerOf } from "../workspace/item-owner.js";
import { STEP_SUMMARY_FILE } from "../workspace/paths.js";
import { fileFormatOf, readTableColumns } from "../workspace/table-columns.js";
import type { ArtifactRegistry, ArtifactRegistrationInput } from "./artifact-registry.js";
import { hashOf, sizeOf, stepEntries, type StepEntry } from "./step-datasets.js";

export type { ArtifactRegistrationInput } from "./artifact-registry.js";

export type ArtifactRegistrationResult = {
    /** The entries that the items stand for. The later stages take them, and do not detect the datasets again. */
    entries: readonly StepEntry[];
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

// ── Registration ─────────────────────────────────────────────────────

/** What the items of a step hold beside its manifest: the title of the step, and the headers of the tables in its directory. */
export type RegisteredStep = { readonly title: string; readonly dir: string };

/** Headers read at one time. */
const HEADER_READS = 16;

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
        return ok({ entries: [], localCount: 0, externalRegistered: 0, externalFailed: 0, failureDetails: [] });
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
    const itemOf = async (entry: StepEntry): Promise<ItemOf<"step">> => {
        const path = `${dbPathPrefix}${entry.path}`;
        const ofStep = { by: "step", runId, stepId, stepTitle: step.title } as const;
        if (entry.kind === "dataset") {
            const { dataset, members } = entry;
            return {
                kind: "dataset",
                dataset,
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
                },
            };
        }
        const artifact = entry.file;
        if (artifact.size === 0 || artifact.hash === emptyHash) {
            log.warn("empty artifact", { path, hash: artifact.hash?.slice(0, 16), size: artifact.size });
        }
        const columns = await readTableColumns(step.dir, artifact.path).match(
            (names) => names,
            (error) => {
                log.warn("the header of a table was not read", { path, error: error.type });
                return null;
            },
        );
        return {
            kind: "file",
            path,
            sizeBytes: artifact.size,
            format: fileFormatOf(artifact.path),
            columns,
            origin: {
                ...ofStep,
                role: artifact.path === STEP_SUMMARY_FILE ? "summary" : "output",
                hash: artifact.hash ?? "",
                artifactType: artifact.type,
                template: templateByPath.get(artifact.path) ?? null,
            },
        };
    };
    const entries = await stepEntries(step.dir, artifacts);
    const items = await allWithConcurrency(
        entries.map((entry) => () => itemOf(entry)),
        HEADER_READS,
    );

    const replaced = await replaceStepItems(db, owner, { runId, stepId }, items);
    if (replaced.isErr()) return err({ kind: "ledger_failed", error: replaced.error });
    if (replaced.value.refused > 0) log.warn("files with a path that no item can hold", { refused: replaced.value.refused });

    const itemPaths = new Set(items.map((item) => item.path));
    const localPaths = new Set(artifacts.map((artifact) => `${dbPathPrefix}${artifact.path}`));
    const registered = await passGate("ArtifactRegistry.register", registry.register(input, session));
    if (registered.isErr()) return err({ kind: "refused", refusal: registered.error });
    const result = registered.value;

    // The registry excluded these from `failed` by its own severity judgement, so
    // this is their only record. Logged here rather than left to the registry:
    // the seam is implementable by an embedder, and a rejection does not get to
    // go unrecorded because one implementation chose not to log it.
    if (result.notCounted && result.notCounted.length > 0) {
        log.warn("registry rejections excluded from the failure count", {
            rejected: result.notCounted.map((f) => ({ path: f.path, error: f.error })),
        });
    }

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
        localCount: artifacts.length,
        externalRegistered: new Set(ofStep.map((reg) => reg.path)).size,
        externalFailed: result.failedCount,
        failureDetails: result.failed,
    });
}

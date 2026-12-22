/**
 * The labels of a sandbox, the same on the Docker backend and on the K8s
 * backend (sandbox-labels spec).
 *
 * Each harness value is a valid K8s label value by construction. A run id is a
 * UUID or a short literal of the harness, a step id obeys the step-id rule of
 * the plan validator, and the harness makes the sandbox id. The analysis id or
 * the source id comes from the host, thus on K8s the host must give one that is a valid
 * label value.
 *
 * The host labels merge first and the harness labels last, thus a harness key
 * wins a clash. The harness stamps each host value as the host gives it and
 * changes no value: a host reconciler uses a label value as a lookup key, and
 * a changed value cannot find its record. On K8s the API server does a check of
 * each value at admission, and it is the authority.
 */

import type { SpawnSession } from "../auth/types.js";
import type { SandboxLabels } from "./types.js";

export const MANAGED_BY_LABEL = "app.kubernetes.io/managed-by";
export const MANAGED_BY_VALUE = "cortex";
export const SANDBOX_ID_LABEL = "cortex/sandbox-id";
export const ANALYSIS_ID_LABEL = "cortex/analysis-id";
export const INDEX_ROOT_ID_LABEL = "cortex/index-root-id";
export const RUN_ID_LABEL = "cortex/run-id";
export const STEP_ID_LABEL = "cortex/step-id";

/**
 * The id of the lease of a machine. A Docker label value has no limit, thus
 * Docker keeps the id as a label. A lease id can be longer than 63 characters
 * and can hold `:`, thus K8s keeps it as a Job annotation.
 */
export const LEASE_ID_KEY = "cortex/owner-workflow-id";

/** A valid K8s label value: 1 to 63 characters, `[A-Za-z0-9._-]` only, a letter or a digit at each end. */
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the K8s label-value grammar: the bounded charset with the letter-or-digit ends; the shape is the K8s validation rule.
const LABEL_VALUE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$/;

/** The harness never applies it to a host value. */
export function isLabelValue(value: string): boolean {
    return LABEL_VALUE.test(value);
}

export function harnessLabels(session: SpawnSession, sandboxId: string): Record<string, string> {
    const labels: Record<string, string> = {
        [MANAGED_BY_LABEL]: MANAGED_BY_VALUE,
        role: "sandbox",
        [SANDBOX_ID_LABEL]: sandboxId,
        [RUN_ID_LABEL]: session.runFrame.runId,
        [STEP_ID_LABEL]: session.runFrame.stepId,
    };
    if (session.scope.kind === "analysis") labels[ANALYSIS_ID_LABEL] = session.scope.analysisId;
    else labels[INDEX_ROOT_ID_LABEL] = session.scope.indexRootId;
    return labels;
}

export function mergeLabels(hostLabels: SandboxLabels, harness: Readonly<Record<string, string>>): Record<string, string> {
    return { ...hostLabels, ...harness };
}

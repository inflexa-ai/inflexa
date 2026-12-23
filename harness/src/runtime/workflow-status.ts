import type { WorkflowStatusString } from "@dbos-inc/dbos-sdk";

/**
 * The statuses of a workflow that did not end. This module imports only a type of the SDK: the state modules read it,
 * and a bundle of the script tools cannot resolve the optional dependencies of the SDK.
 */
export const ACTIVE_STATUSES: WorkflowStatusString[] = ["PENDING", "ENQUEUED", "DELAYED", "SUSPENDED"];

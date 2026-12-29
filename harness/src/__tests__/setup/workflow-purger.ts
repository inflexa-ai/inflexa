import { okAsync } from "neverthrow";

import type { WorkflowPurger } from "../../execution/workflow-purger.js";

/** A ledger with no workflow, for a purge with no DBOS engine. */
export const NO_WORKFLOWS: WorkflowPurger = {
    findByIdPrefix: () => okAsync([]),
    cancel: () => okAsync(undefined),
    deleteWorkflows: () => okAsync(0),
};

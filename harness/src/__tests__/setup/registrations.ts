/**
 * The registry of DBOS is global to the process: a launched engine refuses a registration, and an object registers one
 * time. Thus a test that assembles a runtime and runs no workflow takes the registrations instead of DBOS.
 */

import { DBOS } from "@dbos-inc/dbos-sdk";

export type TakenRegistrations = {
    /** The name of each workflow and of each method of an object that the code registered. */
    readonly names: readonly string[];
    /** Give the registrations back to DBOS. */
    restore(): void;
};

export function takeRegistrations(): TakenRegistrations {
    const registerWorkflow = DBOS.registerWorkflow.bind(DBOS);
    const registerDurableObject = DBOS.registerDurableObject.bind(DBOS);
    const names: string[] = [];
    Reflect.set(DBOS, "registerWorkflow", (workflow: unknown, config?: { readonly name?: string }) => {
        if (config?.name !== undefined) names.push(config.name);
        return workflow;
    });
    Reflect.set(DBOS, "registerDurableObject", (_object: unknown, config: { readonly workflows?: Readonly<Record<string, unknown>> }) => {
        names.push(...Object.keys(config.workflows ?? {}));
    });
    return {
        names,
        restore: () => {
            Reflect.set(DBOS, "registerWorkflow", registerWorkflow);
            Reflect.set(DBOS, "registerDurableObject", registerDurableObject);
        },
    };
}

/**
 * Runs `register` with `prefix` before the name of each workflow. Test files share one process, and DBOS takes a name one time, thus a
 * second file that runs the workflows of the harness gives them names of its own.
 */
export function registerUnder<T>(prefix: string, register: () => T): T {
    const registerWorkflow = DBOS.registerWorkflow.bind(DBOS);
    Reflect.set(DBOS, "registerWorkflow", ((workflow, config) =>
        registerWorkflow(workflow, { ...config, name: `${prefix}-${config?.name ?? workflow.name}` })) satisfies typeof DBOS.registerWorkflow);
    try {
        return register();
    } finally {
        Reflect.set(DBOS, "registerWorkflow", registerWorkflow);
    }
}

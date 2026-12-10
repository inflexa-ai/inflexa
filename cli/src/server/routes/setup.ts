import { Hono } from "hono";
import { z } from "zod";

import type { EngineConflict, EngineSetup, PostgresSetup, SetupEngineRequest, SetupPostgresRequest, SetupStatus } from "../../api/setup.ts";
import { runtimeIds } from "../../lib/container.ts";
import type { LicenseGate } from "../../modules/license/gate.ts";
import { OAUTH_ACCOUNT_KINDS, OAUTH_ACCOUNTS } from "../../modules/infra/oauth_accounts.ts";
import { reservedPortProblem, setupAnswersSchema } from "../../modules/infra/setup_answers.ts";
import type { ServerBoot } from "../boot.ts";
import { apiError, holdConnection, internalError, readBody, type ServerEnv } from "../http.ts";
import { readMachineSandboxReadiness } from "../sandbox_gate.ts";
import { SETUP_RUN_CONFLICT, type SetupService } from "../setup.ts";
import { licenseState } from "./license.ts";

const engineBody: z.ZodType<SetupEngineRequest> = z.object({ runtime: z.enum(runtimeIds) });

/** The `postgres` block of the setup answers, with the reserved-port rule of batch setup. */
const postgresBody: z.ZodType<SetupPostgresRequest> = setupAnswersSchema.shape.postgres.unwrap().superRefine((body, ctx) => {
    const problem = body.port === undefined ? null : reservedPortProblem(body.port);
    if (problem !== null) ctx.addIssue({ code: "custom", message: `The port ${problem}`, path: ["port"] });
});

/**
 * The routes under `/api/v1/setup`: the setup status of each dependency, and the steps of the container engine and of
 * Postgres. A step changes the engine or the stack that a boot uses, thus it answers 409 `conflict` while a boot runs
 * or after the runtime is ready. After a step, the server starts a boot attempt, which reads the setup gate again.
 */
export function setupRoutes(boot: ServerBoot<unknown>, setup: SetupService, license: LicenseGate): Hono<ServerEnv> {
    const routes = new Hono<ServerEnv>();

    /**
     * The 409 of a step while the engine or the stack is in use, or `null` when the phase lets the step run. No await
     * must come between this read and the start of the step: the step sets its busy flag before its first await, and
     * `inflexa setup` writes its marker before it reads `setupBusy`. Thus a step and a run that start together cannot
     * both miss the other.
     */
    function inUse(): string | null {
        if (setup.setupRun() !== null) return SETUP_RUN_CONFLICT;
        const phase = boot.state().phase;
        return phase === "starting" || phase === "ready"
            ? `The server is \`${phase}\`: the engine and the Postgres stack are in use. Setup cannot change them now.`
            : null;
    }

    routes.get("/", async (c) => {
        // Each engine probe can wait for its engine, up to the engine query limit.
        holdConnection(c);
        const gate = license.state();
        const [engine, connection, images] = await Promise.all([setup.engine(), setup.connection(), readMachineSandboxReadiness()]);
        return c.json<SetupStatus>({
            engine,
            postgres: setup.postgres(),
            connection,
            embedding: setup.embedding(),
            signInProviders: OAUTH_ACCOUNT_KINDS.map((id) => ({ id, label: OAUTH_ACCOUNTS[id].label, account: OAUTH_ACCOUNTS[id].account })),
            images,
            // The setup status never asks Nexus: only the GUI starts an activation.
            license: gate.state === "idle" ? null : licenseState(gate),
        });
    });

    routes.put("/engine", async (c) => {
        const body = await readBody(c, engineBody);
        if (body.isErr()) return body.error;
        const busy = inUse();
        if (busy !== null) return apiError(c, "conflict", busy);
        holdConnection(c);
        const selected = await setup.selectEngine(body.value.runtime);
        if (selected.isErr()) {
            const refusal = selected.error;
            switch (refusal.type) {
                case "refused":
                    return apiError(c, "conflict", refusal.message);
                case "engine_refused":
                    return apiError(c, "conflict", refusal.message, { reason: refusal.reason } satisfies EngineConflict);
                case "config_write_failed":
                    return internalError(c, refusal.cause, "save the runtime selection");
                default: {
                    const exhaustive: never = refusal;
                    throw new Error(`unhandled engine selection error: ${JSON.stringify(exhaustive)}`);
                }
            }
        }
        void boot.start();
        return c.json<EngineSetup>(selected.value);
    });

    routes.post("/postgres", async (c) => {
        const body = await readBody(c, postgresBody, { optional: true });
        if (body.isErr()) return body.error;
        const busy = inUse();
        if (busy !== null) return apiError(c, "conflict", busy);
        holdConnection(c);
        const started = await setup.startPostgres(body.value);
        if (started.isErr()) return apiError(c, "conflict", started.error.message);
        void started.value.then((succeeded) => {
            if (succeeded) void boot.start();
        });
        return c.json<PostgresSetup>(setup.postgres(), 202);
    });

    return routes;
}

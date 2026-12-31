/**
 * A host that boots with a provenance log, and shuts down at a byte of stdin. It launches the run `PROV_RUN_ID` of the plan
 * `PROV_PLAN_ID`, when the two are set. It says each entry that its log gets. Its database refuses each fact whose id contains
 * `PROV_REFUSED_FACT`. With `PROV_WORKSPACE`, the agent of a step writes one file below that folder, and the step completes.
 * With `PROV_CHAT`, a person opens one turn after the other, and the chat makes the call of each turn. With `PROV_READ`, each agent
 * outside a step reads that file one time, when its turn has no other call. `PROV_LOG=away`: the log gives no answer, thus each fact
 * stays in the table. `PROV_LOG=none`: the host has no log.
 */

import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { DBOS } from "@dbos-inc/dbos-sdk";
import { createKeypairSigner, keepAllTexts } from "@inflexa-ai/prov-kernel";
import { errAsync, okAsync } from "neverthrow";
import { Pool } from "pg";
import { z } from "zod";

import { silentLogger } from "../../__tests__/setup/logger.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { AgentSession } from "../../auth/types.js";
import { createInMemoryCatalog } from "../../catalog/memory.js";
import { singleCatalog } from "../../catalog/owner.js";
import { createDbosRunLauncher } from "../../execution/dbos-run-launcher.js";
import { createNoopArtifactRegistry } from "../../execution/noop-artifact-registry.js";
import { parseJsonAs } from "../../lib/parse-json.js";
import { insertProvEvents } from "../../state/prov-events.js";
import { callTools, reply, scriptedModel, type ScriptStep, text, toolCall } from "../../testing.js";
import { diskReads } from "../../workspace/__fixtures__/read-access.js";
import { createWorkspaceFilesystem } from "../../workspace/filesystem.js";
import { EMPTY_PROJECT_VIEW } from "../../workspace/project-view.js";
import type { ConversationAssemblyDeps, CoreWorkflowDeps } from "../assemble.js";
import { bootHarness } from "../boot.js";
import { constructionSandbox, constructionWorkflows, conversationDeps } from "./construction-core.js";
import { QUIET_LOOK } from "../../tasks/__fixtures__/look-ports.js";

const { DB_PG_HOST = "", DB_PG_PORT = "", DB_PG_USER = "", DB_PG_PASSWORD = "", DB_PG_NAME = "" } = process.env;
const { PROV_ANALYSIS_ID = "", PROV_PLAN_ID, PROV_RUN_ID, PROV_REFUSED_FACT, PROV_WORKSPACE, PROV_CHAT, PROV_READ, PROV_LOG } = process.env;
const pool = new Pool({ host: DB_PG_HOST, port: Number(DB_PG_PORT), user: DB_PG_USER, password: DB_PG_PASSWORD, database: DB_PG_NAME });
const say = (line: string): void => void process.stdout.write(`${line}\n`);
if (PROV_REFUSED_FACT !== undefined) {
    let refusals = 0;
    // The waits between the tries of a status write are not under test.
    const runStep = DBOS.runStep.bind(DBOS);
    Object.assign(DBOS, {
        runStep: ((act, config) => runStep(act, { ...config, intervalSeconds: 0.01, backoffRate: 1 })) satisfies typeof DBOS.runStep,
    });
    pool.on("connect", (client) => {
        const query: (...args: unknown[]) => unknown = client.query.bind(client);
        Object.assign(client, {
            query: (...args: unknown[]): unknown => {
                const statement = JSON.stringify(args);
                if (!statement.includes("INSERT INTO cortex_prov_events") || !statement.includes(PROV_REFUSED_FACT)) return query(...args);
                refusals++;
                say(`refused ${String(refusals)}`);
                return Promise.reject(new Error("the database is away"));
            },
        });
    });
}
const signer = createKeypairSigner(await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]));

const EnvelopeSchema = z.object({ payload: z.string() });
const StatementSchema = z.object({ predicate: z.object({ eventId: z.string() }) });
const eventIdOf = (envelope: string): string =>
    parseJsonAs(Buffer.from(parseJsonAs(envelope, EnvelopeSchema).payload, "base64").toString(), StatementSchema).predicate.eventId;

function writesOneFile(workspace: string | undefined): Partial<CoreWorkflowDeps["sandboxStep"]> {
    if (workspace === undefined) return {};
    const resolveWorkspaceRoot = (): Promise<string> => Promise.resolve(workspace);
    const { provider } = scriptedModel([
        callTools(toolCall("c1", "write_file", { path: "notes.txt", content: "one" })),
        reply([text("done")]),
        reply([text("no notes")]),
        callTools(toolCall("s1", "submit", { summary: "The notes are in notes.txt." })),
        reply([text("done")]),
    ]);
    return {
        provider,
        resolveWorkspaceRoot,
        resolveStepDir: ({ runId, stepId }) => Promise.resolve(join(workspace, "runs", runId, stepId)),
        artifactRegistry: createNoopArtifactRegistry({ resolveWorkspaceRoot, resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW) }),
        embedding: { dimensions: 3, embed: (texts) => okAsync(texts.map(() => [0, 0, 0])) },
    };
}

const ChatSchema = z.array(z.object({ threadId: z.string(), call: z.object({ tool: z.string(), input: z.json() }).optional() }));
/** The turns of a person, each with its thread. */
export type HostChat = z.infer<typeof ChatSchema>;
const turns: HostChat = PROV_CHAT === undefined ? [] : parseJsonAs(PROV_CHAT, ChatSchema);
const person = {
    identity: { user: "u-42", org: "org-1" },
    scope: { kind: "analysis", analysisId: PROV_ANALYSIS_ID, projectId: "p1" },
    auth: makeLocalAuth(),
} as const;

const done = reply([text("done")]);
const answer: ScriptStep = ({ prompt }) =>
    PROV_READ === undefined || JSON.stringify(prompt).includes('"toolCallId":"read"') ? done : callTools(toolCall("read", "read_file", { path: PROV_READ }));
/** The replies for an agent that no call of `PROV_CHAT` names, and for the turns that no person opened. */
const spare = Array.from({ length: 20 }, () => answer);

function chatDeps(): Partial<ConversationAssemblyDeps> {
    if (PROV_CHAT === undefined) return {};
    const script = turns.flatMap(({ call }) =>
        call === undefined ? [answer, ...(PROV_READ === undefined ? [] : [answer])] : [callTools(toolCall("c1", call.tool, call.input)), answer],
    );
    const resolveWorkspaceRoot = (): Promise<string> => Promise.resolve(PROV_WORKSPACE ?? "");
    return {
        provider: scriptedModel([...script, ...spare]).provider,
        resolveWorkspaceRoot,
        workspaceFs: createWorkspaceFilesystem(diskReads({ resolveWorkspaceRoot, resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW) })),
    };
}

const workflows = constructionWorkflows();
const { runtime, shutdown } = await bootHarness({
    core: {
        ...QUIET_LOOK,
        mcp: { stdio: "allow" },
        resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
        conversation: { ...conversationDeps(), pool, runLauncher: createDbosRunLauncher({ pool }), ...chatDeps() },
        credentialFor: () => person,
        workflows: {
            ...workflows,
            sandboxStep: { ...workflows.sandboxStep, pool, ...writesOneFile(PROV_WORKSPACE) },
            buildExecuteAnalysis: (sandboxStep) => {
                const built = workflows.buildExecuteAnalysis(sandboxStep);
                const provider = PROV_READ === undefined ? built.provider : scriptedModel(spare).provider;
                return { ...built, provider, pool, sandboxStepCallable: sandboxStep };
            },
        },
        sandbox: constructionSandbox(),
        catalogs: singleCatalog(createInMemoryCatalog()),
    },
    pool,
    dbos: {
        dbHost: DB_PG_HOST,
        dbPort: DB_PG_PORT,
        dbName: DB_PG_NAME,
        dbUser: DB_PG_USER,
        dbPassword: DB_PG_PASSWORD,
        dbSslMode: "disable",
        appName: "prov-log-host",
        executorId: "prov-log-host",
    },
    connectionBudget: {},
    logger: silentLogger,
    // A call that waits for the store does not end, thus the stop does not wait for it.
    backgroundDrainMs: 200,
    provenanceLog:
        PROV_LOG !== "none"
            ? {
                  store: {
                      originOf: () => okAsync("prov.example.org/test"),
                      append: (_analysisId, envelopes) => {
                          if (PROV_LOG === "away") return errAsync({ type: "retry", cause: new Error("the log is away") });
                          for (const envelope of envelopes) say(`entry ${eventIdOf(envelope)}`);
                          say(`appended ${String(envelopes.length)}`);
                          return okAsync(undefined);
                      },
                      read: () => okAsync({ leaves: [], headSeq: -1 }),
                      writeDocument: () => okAsync(undefined),
                  },
                  signer,
                  actors: {
                      program: () => ({ kind: "system", label: "host", version: "1.0.0" }),
                      person: (id) => ({ kind: "user", id }),
                      starterOf: (id) => ({ kind: "user", id }),
                      providerOf: () => undefined,
                  },
                  phiFilter: keepAllTexts,
              }
            : undefined,
});
// The last work of a harness that stops: a background call that reports facts while the shutdown waits for it.
if (PROV_REFUSED_FACT === undefined)
    Object.assign(runtime.backgroundCalls, {
        drain: async () => {
            const rows = ["late-1", "late-2"].map((eventId) => ({ analysisId: PROV_ANALYSIS_ID, eventId, scope: "analysis", delta: "{}", gap: null }));
            (await insertProvEvents(pool, rows))._unsafeUnwrap();
        },
    });
if (PROV_PLAN_ID !== undefined) {
    const session: AgentSession = {
        ...person,
        provenance: { agentId: "test", callPath: [] },
    };
    (await runtime.launchPlanRun({ session, planId: PROV_PLAN_ID, runId: PROV_RUN_ID }))._unsafeUnwrap();
}
for (const { threadId } of turns) {
    const opened = await runtime.chatTurns.open(person, { analysisId: PROV_ANALYSIS_ID, threadId, messageId: randomUUID(), userInput: "go on" });
    if (opened.kind !== "started") throw new Error(`the turn did not start: ${opened.kind}`);
    const end = await runtime.chatTurns.outcome(opened.turnId);
    say(`turn ${opened.turnId} ${end?.status ?? "none"}`);
}
say("booted");
await once(process.stdin, "data");
await shutdown("SIGTERM");
say("stopped");
// The test reads the last line of a live process, and then it kills the process.
await sleep(60_000);

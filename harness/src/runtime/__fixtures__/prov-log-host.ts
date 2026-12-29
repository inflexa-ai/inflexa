/** A host that boots with a provenance log, and shuts down at a byte of stdin. */

import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";

import { createKeypairSigner } from "@inflexa-ai/prov-kernel";
import { okAsync } from "neverthrow";
import { Pool } from "pg";

import { silentLogger } from "../../__tests__/setup/logger.js";
import { createInMemoryCatalog } from "../../catalog/memory.js";
import { singleCatalog } from "../../catalog/owner.js";
import { insertProvEvents } from "../../state/prov-events.js";
import { EMPTY_PROJECT_VIEW } from "../../workspace/project-view.js";
import { bootHarness } from "../boot.js";
import { constructionSandbox, constructionWorkflows, conversationDeps } from "./construction-core.js";

const { DB_PG_HOST = "", DB_PG_PORT = "", DB_PG_USER = "", DB_PG_PASSWORD = "", DB_PG_NAME = "", PROV_ANALYSIS_ID = "" } = process.env;
const pool = new Pool({ host: DB_PG_HOST, port: Number(DB_PG_PORT), user: DB_PG_USER, password: DB_PG_PASSWORD, database: DB_PG_NAME });
const say = (line: string): void => void process.stdout.write(`${line}\n`);
const signer = createKeypairSigner(await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]));

const { runtime, shutdown } = await bootHarness({
    core: {
        mcp: { stdio: "allow" },
        resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
        conversation: conversationDeps(),
        workflows: constructionWorkflows(),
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
    provenanceLog: {
        store: {
            originOf: () => okAsync("prov.example.org/test"),
            append: (_analysisId, envelopes) => {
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
    },
});
// The last work of a harness that stops: a background call that reports facts while the shutdown waits for it.
Object.assign(runtime.backgroundCalls, {
    drain: async () => {
        const rows = ["late-1", "late-2"].map((eventId) => ({ analysisId: PROV_ANALYSIS_ID, eventId, scope: "analysis", delta: "{}", gap: null }));
        (await insertProvEvents(pool, rows))._unsafeUnwrap();
    },
});
say("booted");
await once(process.stdin, "data");
await shutdown("SIGTERM");
say("stopped");
// The test reads the last line of a live process, and then it kills the process.
await sleep(60_000);

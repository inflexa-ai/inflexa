/**
 * A host process for the tests that stop one. It launches the engine on the database of `DB_PG_*`, holds the index root
 * `PROFILE_INDEX_ROOT_ID` with no file, and prints `ready`. At a byte of stdin it triggers the profile and prints the
 * outcome. It runs until a signal.
 */

import { once } from "node:events";

import { okAsync } from "neverthrow";
import { Pool } from "pg";

import { makeLocalAuth } from "../../auth/local-auth-context.js";
import { createLocalRunAuthorizer } from "../../auth/local-run-authorizer.js";
import { createInMemoryCatalog, testCatalogServices } from "../../catalog/memory.js";
import { createDbosRunLauncher } from "../../execution/dbos-run-launcher.js";
import { createNoopLogger } from "../../lib/console-logger.js";
import { launchDbos } from "../../runtime/dbos.js";
import { fakeLeases, leaseOverClient } from "../../sandbox/__fixtures__/leases.js";
import { makeFakeSandboxClient } from "../../agents/sandbox/__fixtures__/deps.js";
import { scriptedModel } from "../../testing.js";
import { memoryHost } from "../../workspace/__fixtures__/read-access.js";
import { createWorkspaceFilesystem } from "../../workspace/filesystem.js";
import type { ResolveProjectView } from "../../workspace/project-view.js";
import { profileQueueOf, registerIndexRootProfileWorkflow, triggerIndexRootProfile } from "../index-root-profile.js";
import { QUIET_LOOK } from "./look-ports.js";

const { DB_PG_HOST = "", DB_PG_PORT = "", DB_PG_USER = "", DB_PG_PASSWORD = "", DB_PG_NAME = "", PROFILE_INDEX_ROOT_ID: indexRootId = "" } = process.env;
const pool = new Pool({ host: DB_PG_HOST, port: Number(DB_PG_PORT), user: DB_PG_USER, password: DB_PG_PASSWORD, database: DB_PG_NAME });
const logger = createNoopLogger();

const resolveProjectView: ResolveProjectView = () =>
    Promise.resolve({
        project: { indexRoots: [{ indexRootId, name: "Study", root: { hostPath: `/none/${indexRootId}` }, protected: false }] },
        output: null,
        outputsProtected: false,
        siblings: [],
    });
const machine = { sandboxId: "sb-test", host: "127.0.0.1", port: 8765, backend: "docker" as const };
const shared = {
    logger,
    pool,
    resolveProjectView,
    runAuthorizer: createLocalRunAuthorizer(),
    runLauncher: createDbosRunLauncher({ pool }),
    queue: profileQueueOf(),
};

const workflow = registerIndexRootProfileWorkflow({
    ...shared,
    ...QUIET_LOOK,
    provider: scriptedModel([]).provider,
    model: "test-model",
    leases: fakeLeases(leaseOverClient(makeFakeSandboxClient(), machine, { held: false })),
    workspaceFs: createWorkspaceFilesystem({ files: memoryHost({}).host, resolveProjectView }),
    resolveWorkspaceRoot: (id) => Promise.resolve(`/none/${id}`),
    services: testCatalogServices(createInMemoryCatalog()),
    embedding: { dimensions: 3, embed: (texts) => okAsync(texts.map(() => [1, 0, 0])) },
});
await launchDbos({
    config: {
        dbHost: DB_PG_HOST,
        dbPort: DB_PG_PORT,
        dbName: DB_PG_NAME,
        dbUser: DB_PG_USER,
        dbPassword: DB_PG_PASSWORD,
        dbSslMode: "disable",
        appName: "profile-host",
        applicationVersion: "profile-host-1",
        executorId: "profile-host",
    },
    logger,
});
process.stdout.write("ready\n");

await once(process.stdin, "data");
const triggered = await triggerIndexRootProfile({ ...shared, workflow }, { auth: makeLocalAuth(), indexRootId });
process.stdout.write(`${triggered._unsafeUnwrap()}\n`);
await new Promise(() => {});

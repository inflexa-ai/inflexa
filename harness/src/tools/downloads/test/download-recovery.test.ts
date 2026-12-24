import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import { DBOS } from "@dbos-inc/dbos-sdk";
import { errAsync, okAsync } from "neverthrow";

import { crashPoint, recoverAtCrashPoint } from "../../../__tests__/setup/dbos-crash.js";
import { setupDbosForTests, type DbosTestRig } from "../../../__tests__/setup/dbos.js";
import type { NetworkOpts } from "../../../downloads/request.js";
import { refusingReadAccess } from "../../../workspace/__fixtures__/read-access.js";
import { EMPTY_PROJECT_VIEW } from "../../../workspace/project-view.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { createDownloadTool } from "../download.js";

// DBOS refuses a registration after its launch, thus an engine that an earlier file launched stops first.
if (DBOS.isInitialized()) await DBOS.shutdown();

const APPROVED = "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567";
const LATER = "ffffffffffffffffffffffffffffffffffffffff";

let rig: DbosTestRig;
let folder = "";
let branch = APPROVED;
const asked: (string | undefined)[] = [];
const requests: string[] = [];

const network: NetworkOpts = {
    resolveHost: () => Promise.resolve([{ address: "93.184.216.34", family: 4 }]),
    request: (url) => {
        requests.push(url.pathname);
        const answer = (text: string): ReturnType<NetworkOpts["request"]> =>
            Promise.resolve({ status: 200, headers: {}, body: Readable.from([Buffer.from(text)]) });
        if (url.pathname.endsWith("/commits/main")) return answer(branch);
        if (url.pathname.includes("/git/trees/")) {
            return answer(JSON.stringify({ truncated: false, tree: [{ path: "a.R", mode: "100644", type: "blob", size: 1 }] }));
        }
        return Promise.resolve({ status: 404, headers: {}, body: Readable.from([]) });
    },
    pause: () => Promise.resolve(),
};

/** The ask and the call of the tool, as the body of a turn runs them. A new process has no memory of the ask, thus each run makes its own tool. */
const callInWorkflow = DBOS.registerWorkflow(
    async (): Promise<void> => {
        const tool = createDownloadTool({
            options: { port: { folderOf: () => okAsync({ hostPath: folder }), filesComplete: () => errAsync({ reason: "no file", suspend: false }) } },
            pool: rig.pool,
            resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
            readAccess: refusingReadAccess,
            githubToken: () => Promise.resolve(undefined),
            network,
        });
        const { ctx } = makeToolContext();
        const source = { kind: "github", repository: "acme/tools", ref: "main" } as const;
        const reason = "Run the tool of the paper";
        asked.push((await tool.approval?.({ source, reason }, ctx))?.command);
        await crashPoint();
        await DBOS.runStep(async () => void (await tool.execute({ source, reason }, ctx)), { name: "test.call" });
    },
    { name: "test-download-recovery" },
);

beforeAll(async () => {
    rig = await setupDbosForTests("download_recovery");
    await DBOS.launch();
    folder = await mkdtemp(join(tmpdir(), "download-recovery-"));
});

afterAll(async () => {
    await rm(folder, { recursive: true, force: true });
    await rig.drop();
});

test("a recovery after the answer copies the commit that the ask showed, also when the branch moved", async () => {
    const workflowID = rig.nextWorkflowId("download-");
    const first = await DBOS.startWorkflow(callInWorkflow, { workflowID })();
    first.getResult().catch(() => undefined);

    const recovered = await recoverAtCrashPoint(workflowID, () => {
        if (asked.length === 0) return false;
        branch = LATER;
        return true;
    });
    await recovered.getResult();

    expect(asked).toEqual([`copy github.com/acme/tools@${APPROVED}`, `copy github.com/acme/tools@${APPROVED}`]);
    expect(requests.filter((path) => path.includes("/tarball/"))).toEqual([`/repos/acme/tools/tarball/${APPROVED}`]);
});

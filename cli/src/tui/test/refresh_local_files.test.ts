import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { buildAnalysis, buildWorkspace } from "../../test_support/builders.ts";
import { fakeClient } from "../../test_support/fake_client.ts";
import { refreshLocalFiles } from "../commands.tsx";
import { __setBootStateForTest } from "../hooks/boot.ts";
import { __resetNoticesForTest, currentNotice } from "../hooks/notice.ts";
import { localFilesChanges } from "../layout/local_files.tsx";

const SOURCE = {
    id: "s1",
    kind: "local",
    name: "Local files",
    state: { kind: "ready" },
    itemCount: 1,
    stagedFiles: 4,
    stagedBytes: 10,
    sizeAlert: false,
    copyWarning: null,
    lastPassCounts: null,
    workPending: false,
};

function sourcesAnswer(sources: object[]): { status: number; body: object } {
    return { status: 200, body: { sources, total: sources.length, page: 0, perPage: 1, hasMore: false } };
}

const ws = buildWorkspace({ analysis: buildAnalysis({ projectId: "p1" }) });

describe("refreshLocalFiles", () => {
    beforeEach(() => __setBootStateForTest({ phase: "ready", model: "m", connection: { provider: "anthropic", mode: "cliproxy" } }));
    afterEach(() => {
        __setBootStateForTest({ phase: "idle" });
        __resetNoticesForTest();
    });

    test("runs a pass of the source, tells the outcome with no state of the profile, and pokes the rail", async () => {
        const client = fakeClient((req) => (req.method === "POST" ? { status: 200, body: { ...SOURCE, lastPass: null } } : sourcesAnswer([SOURCE])));
        const before = localFilesChanges();

        await refreshLocalFiles(ws, client.opts);

        expect(client.requests.map((r) => `${r.method} ${r.path}`)).toContain("POST /api/v1/projects/p1/sources/s1/refresh");
        expect(currentNotice()?.text).toBe("Local files: 4 files staged");
        expect(localFilesChanges()).toBe(before + 1);
    });

    test("a project with no source gets a notice, and no refresh request", async () => {
        const client = fakeClient(() => sourcesAnswer([]));

        await refreshLocalFiles(ws, client.opts);

        expect(currentNotice()?.text).toContain("no Local files");
        expect(client.requests.filter((r) => r.method === "POST")).toEqual([]);
    });

    test("a refusal of the sandbox gate shows the line of the server", async () => {
        const client = fakeClient((req) =>
            req.method === "POST" ? { status: 409, body: { error: "conflict", message: "The sandbox image is not installed." } } : sourcesAnswer([SOURCE]),
        );

        await refreshLocalFiles(ws, client.opts);

        expect(currentNotice()?.text).toBe("Could not start: The sandbox image is not installed.");
    });

    test("before the runtime is ready, it refuses with a notice and sends nothing", async () => {
        __setBootStateForTest({ phase: "idle" });
        const client = fakeClient(() => sourcesAnswer([SOURCE]));

        await refreshLocalFiles(ws, client.opts);

        expect(client.requests).toEqual([]);
        expect(currentNotice()).not.toBeNull();
    });
});

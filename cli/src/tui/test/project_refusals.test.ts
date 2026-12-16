import { afterEach, describe, expect, test } from "bun:test";

import { buildAnalysis, buildWorkspace } from "../../test_support/builders.ts";
import { fakeClient } from "../../test_support/fake_client.ts";
import { moveToProject, removeProject } from "../commands.tsx";
import { __resetNoticesForTest, currentNotice } from "../hooks/notice.ts";

const ws = buildWorkspace({ analysis: buildAnalysis({ id: "a1", projectId: "p1" }) });

function refusal(error: string, message: string): ReturnType<typeof fakeClient> {
    return fakeClient(() => ({ status: 409, body: { error, message } }));
}

describe("the 409 refusals of a project", () => {
    afterEach(() => __resetNoticesForTest());

    test("a busy move shows the line of the server, and moves nothing", async () => {
        const client = refusal("busy", "The analysis has a run in flight. Wait for it to end, then move it.");
        await moveToProject(ws, "a1", "p2", client.opts);
        expect(currentNotice()).toMatchObject({ kind: "error", text: "The analysis has a run in flight. Wait for it to end, then move it." });
        expect(client.requests.map((r) => `${r.method} ${r.path}`)).toEqual(["PATCH /api/v1/analyses/a1"]);
    });

    test("a join on another file system shows the line of the server", async () => {
        const client = refusal("other_file_system", "The analyses of project trial are on another file system.");
        await moveToProject(ws, "a1", "p2", client.opts);
        expect(currentNotice()).toMatchObject({ kind: "error", text: "The analyses of project trial are on another file system." });
    });

    test("the delete of a project with analyses shows the line of the server", async () => {
        const client = refusal("conflict", "Project trial holds 2 analyses. Move or delete them first.");
        await removeProject({ id: "p1", name: "trial" }, client.opts);
        expect(currentNotice()).toMatchObject({ kind: "error", text: "Project trial holds 2 analyses. Move or delete them first." });
        expect(client.requests.map((r) => r.method)).toEqual(["DELETE"]);
    });
});

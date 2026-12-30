import { afterEach, beforeEach, describe, expect, onTestFinished, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import * as helpers from "@inflexa-ai/harness/lib/fs-helpers.js";
import type { ReportView } from "@inflexa-ai/harness/contracts/report-view.js";
import { resolveReportAssetFromInstallation } from "@inflexa-ai/harness/report-render/asset-lookup.js";
import { createReportFiles } from "@inflexa-ai/harness/report-render/export-files.js";
import { Hono } from "hono";
import { err, ok } from "neverthrow";
import { z } from "zod";

import { insertAnchor, updateAnchorCachedPath } from "../../../db/primary_mutation.ts";
import { env } from "../../../lib/env.ts";
import { releaseInstanceLock } from "../../../lib/lock.ts";
import { asStr256 } from "../../../lib/types.ts";
import { workspaceRootForAnalysisId } from "../../../modules/analysis/output.ts";
import { writeMarker } from "../../../modules/anchor/marker.ts";
import { freshDb, insertTestAnalysis } from "../../../test_support/db.ts";
import { errorBody, jsonBody } from "../../../test_support/response_body.ts";
import { idleBoot } from "../../../test_support/server.ts";
import type { ServerBoot } from "../../boot.ts";
import { reportRoutes } from "../reports.ts";

type Reports = Parameters<typeof reportRoutes>[0] extends ServerBoot<infer R> ? R : never;

function viewWith(title: string): ReportView {
    return { version: 1, document: { title, sections: [] }, values: {}, citations: {}, sources: [], markers: {} };
}

const VIEW = viewWith("A draft of the response");
const RECORDED = viewWith("Response to the treatment");

let home = "";
let outside = "";
let root = "";
let current = true;

/** The routes over a runtime whose thread `t1` holds a version and a later draft, whose thread `draft` holds a draft alone, and whose thread `broken` does not read. */
function app(): Hono {
    const unreadable = err({ type: "report_unavailable" as const, detail: "the database is gone" });
    const runtime: Reports = {
        reports: {
            draftView: ({ scope }) => {
                const threadId = "threadId" in scope ? scope.threadId : undefined;
                if (threadId === "broken") return Promise.resolve(unreadable);
                return Promise.resolve(ok(threadId === "t1" || threadId === "draft" ? { view: VIEW, current } : null));
            },
            versionView: ({ scope }) => {
                const threadId = "threadId" in scope ? scope.threadId : undefined;
                if (threadId === "broken") return Promise.resolve(unreadable);
                return Promise.resolve(ok(threadId === "t1" ? { view: RECORDED, versionId: "v1" } : null));
            },
            ...createReportFiles(resolveReportAssetFromInstallation),
        },
    };
    const boot: ServerBoot<Reports> = { ...idleBoot(), runtime: () => runtime };
    return new Hono().route("/:analysisId/report-sessions", reportRoutes(boot));
}

function exportOf(thread: string, body: unknown): Response | Promise<Response> {
    return app().request(`/a1/report-sessions/${thread}/export`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });
}

beforeEach(async () => {
    freshDb();
    current = true;
    // realpath so the paths match the canonical paths of the route (macOS /var -> /private/var).
    home = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-reports-")));
    outside = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-reports-outside-")));
    (await writeMarker(home, "A1"))._unsafeUnwrap();
    insertAnchor({ id: "A1", createdAt: 1, updatedAt: 1, cachedPath: home, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
    insertTestAnalysis({ id: "a1", createdAt: 1, updatedAt: 1, name: asStr256("A"), slug: "a", anchorId: "A1", projectId: "p1" });
    root = (await workspaceRootForAnalysisId("a1"))._unsafeUnwrap();
});

afterEach(() => {
    releaseInstanceLock("a1");
    rmSync(home, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
});

describe("GET /:threadId/view", () => {
    test("gives the view of the last finished draft, and whether the draft changed after it", async () => {
        current = false;
        const response = await app().request("/a1/report-sessions/t1/view");
        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ view: VIEW, current: false });
    });

    test("a session with no finished draft, an unknown analysis, and an id that is no name give 404", async () => {
        for (const path of ["/a1/report-sessions/t2/view", "/nope/report-sessions/t1/view", "/a1/report-sessions/t%5C1/view"]) {
            const response = await app().request(path);
            expect(response.status).toBe(404);
            expect((await errorBody(response)).error).toBe("not_found");
        }
    });

    test("a report that does not read gives 500, and the response does not name the cause", async () => {
        const response = await app().request("/a1/report-sessions/broken/view");
        expect(response.status).toBe(500);
        expect((await errorBody(response)).message).not.toContain("database");
    });
});

describe("GET /:threadId/recorded", () => {
    test("gives the view of the recorded version with its id, also when a later draft exists", async () => {
        const response = await app().request("/a1/report-sessions/t1/recorded");
        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ view: RECORDED, versionId: "v1" });
    });

    test("a session with a draft alone, an unknown analysis, and an id that is no name give 404", async () => {
        for (const path of ["/a1/report-sessions/draft/recorded", "/nope/report-sessions/t1/recorded", "/a1/report-sessions/t%5C1/recorded"]) {
            const response = await app().request(path);
            expect(response.status).toBe(404);
            expect((await errorBody(response)).error).toBe("not_found");
        }
    });

    test("a recorded version that does not show gives 500, and the response does not name the cause", async () => {
        const response = await app().request("/a1/report-sessions/broken/recorded");
        expect(response.status).toBe(500);
        expect((await errorBody(response)).message).not.toContain("database");
    });
});

describe("POST /:threadId/export", () => {
    test("writes the HTML file and the Word file into the folder of the report session, and a second export replaces the file", async () => {
        const html = join(root, "report-sessions", "t1", "report.html");
        const docx = join(root, "report-sessions", "t1", "report.docx");
        for (let i = 0; i < 2; i++) {
            const response = await exportOf("t1", { format: "html" });
            expect(response.status).toBe(200);
            expect(await jsonBody(response)).toEqual({ path: html, current: true });
        }
        const page = readFileSync(html, "utf8");
        expect(page.startsWith("<!doctype html>")).toBe(true);
        expect(page).toContain("Response to the treatment</h1>");

        expect(await jsonBody(exportOf("t1", { format: "docx" }))).toEqual({ path: docx, current: true });
        const word = readFileSync(docx);
        expect(word.subarray(0, 4).toString("latin1")).toBe("PK\u0003\u0004");
        expect(word.includes("word/document.xml")).toBe(true);
    });

    test("`output` names the file, and nothing lands in the workspace", async () => {
        const output = join(outside, "for-the-pi.docx");
        expect(await jsonBody(exportOf("t1", { format: "docx", output }))).toEqual({ path: output, current: true });
        expect(existsSync(output)).toBe(true);
        expect(existsSync(join(root, "report-sessions"))).toBe(false);
    });

    test("a relative `output` and an unknown format give 400", async () => {
        for (const body of [{ format: "html", output: "report.html" }, { format: "pdf" }]) {
            const response = await exportOf("t1", body);
            expect(response.status).toBe(400);
            expect((await errorBody(response)).error).toBe("validation_error");
        }
    });

    test("`draft` exports the last finished draft, and says whether the agent changed it since", async () => {
        current = false;
        const output = join(outside, "draft.html");
        expect(await jsonBody(exportOf("t1", { format: "html", draft: true, output }))).toEqual({ path: output, current: false });
        expect(readFileSync(output, "utf8")).toContain("A draft of the response</h1>");
    });

    test("`preview` writes into a private folder that no agent reaches, and each preview has its own file", async () => {
        const paths = await Promise.all(
            [1, 2].map(async () => {
                const response = await exportOf("t1", { format: "html", preview: true });
                return z.object({ path: z.string() }).parse(await response.json()).path;
            }),
        );
        expect(new Set(paths).size).toBe(2);
        for (const path of paths) {
            expect(path.startsWith(env.previewsDir + sep)).toBe(true);
            expect(readFileSync(path, "utf8")).toContain("Response to the treatment</h1>");
            if (process.platform !== "win32") expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
        }
        expect(existsSync(join(root, "report-sessions"))).toBe(false);
    });

    test("an `output` beside `preview` gives 400", async () => {
        expect((await exportOf("t1", { format: "html", preview: true, output: join(outside, "x.html") })).status).toBe(400);
    });

    test("an `output` that is a link is refused also outside the workspace", async () => {
        const victim = join(outside, "victim.html");
        writeFileSync(victim, "original");
        symlinkSync(victim, join(outside, "link.html"));
        expect((await exportOf("t1", { format: "html", output: join(outside, "link.html") })).status).toBe(500);
        expect(readFileSync(victim, "utf8")).toBe("original");
    });

    test("another name of the workspace keeps its confinement", async () => {
        const victim = join(outside, "report.html");
        writeFileSync(victim, "original");
        mkdirSync(join(root, "report-sessions"), { recursive: true });
        symlinkSync(outside, join(root, "report-sessions", "t1"));
        const alias = join(outside, "alias");
        symlinkSync(root, alias);
        const names = [alias, join(dirname(root), basename(root).toUpperCase())].filter((name) => existsSync(name));
        for (const name of names) {
            expect((await exportOf("t1", { format: "html", output: join(name, "report-sessions", "t1", "report.html") })).status).toBe(500);
        }
        expect(readFileSync(victim, "utf8")).toBe("original");

        expect((await exportOf("t1", { format: "html", output: join(alias, "report.html") })).status).toBe(200);
        expect(existsSync(join(root, "report.html"))).toBe(true);
    });

    test("a folder of the workspace that is another one after its check gets no report", async () => {
        const [run, before] = [join(root, "run"), join(root, "before")];
        mkdirSync(run, { recursive: true });
        const victim = join(outside, "report.html");
        writeFileSync(victim, "original");
        const alias = join(outside, "alias");
        symlinkSync(run, alias);
        const { writeFileWithinRoot } = helpers;
        const write = spyOn(helpers, "writeFileWithinRoot").mockImplementation((...args) => {
            renameSync(run, before);
            symlinkSync(outside, run);
            return writeFileWithinRoot(...args);
        });
        onTestFinished(() => write.mockRestore());

        expect((await exportOf("t1", { format: "html", output: join(alias, "report.html") })).status).toBe(500);

        expect(write).toHaveBeenCalledTimes(1);
        expect(readFileSync(victim, "utf8")).toBe("original");
    });

    test("a report goes to the folder of the analysis now, after the folder changed", async () => {
        const moved = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-reports-moved-")));
        onTestFinished(() => rmSync(moved, { recursive: true, force: true }));
        (await writeMarker(moved, "A1"))._unsafeUnwrap();
        updateAnchorCachedPath("A1", home, moved)._unsafeUnwrap();

        const response = await exportOf("t1", { format: "html" });

        expect(response.status).toBe(200);
        const path = join(moved, ".inflexa", "analyses", "a", "report-sessions", "t1", "report.html");
        expect(await jsonBody(response)).toMatchObject({ path });
        expect(existsSync(path)).toBe(true);
        expect(existsSync(join(root, "report-sessions"))).toBe(false);
    });

    test("an `output` is refused when the workspace is not available, because no check of its place is possible", async () => {
        rmSync(home, { recursive: true, force: true });
        const output = join(outside, "x.html");
        expect((await exportOf("t1", { format: "html", output })).status).toBe(409);
        expect(existsSync(output)).toBe(false);
    });

    test("a session with no recorded version names the choice of the draft", async () => {
        const response = await exportOf("draft", { format: "html" });
        expect(response.status).toBe(404);
        expect((await errorBody(response)).message).toBe("This report has no recorded version yet. Export its draft instead.");
    });

    test("a session with no finished draft gives 404 and writes nothing", async () => {
        const response = await exportOf("t2", { format: "html", draft: true });
        expect(response.status).toBe(404);
        expect(existsSync(join(root, "report-sessions"))).toBe(false);
    });

    test("a link that an agent left at the folder or at the file never moves the write out of the workspace", async () => {
        const victim = join(outside, "report.html");
        mkdirSync(join(root, "report-sessions"), { recursive: true });
        symlinkSync(outside, join(root, "report-sessions", "t1"));
        expect((await exportOf("t1", { format: "html" })).status).toBe(500);
        expect(existsSync(victim)).toBe(false);

        rmSync(join(root, "report-sessions", "t1"));
        mkdirSync(join(root, "report-sessions", "t1"));
        symlinkSync(victim, join(root, "report-sessions", "t1", "report.html"));
        expect((await exportOf("t1", { format: "html" })).status).toBe(500);
        expect((await exportOf("t1", { format: "html", output: join(root, "report-sessions", "t1", "report.html") })).status).toBe(500);
        expect(existsSync(victim)).toBe(false);
    });
});

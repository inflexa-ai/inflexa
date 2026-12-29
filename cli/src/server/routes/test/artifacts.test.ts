import { randomUUIDv7 } from "bun";
import { afterAll, afterEach, beforeEach, describe, expect, onTestFinished, spyOn, test } from "bun:test";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    renameSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkspaceFilesystem, queryFileNotes, type ArtifactPage, type ArtifactPageQuery, type ToolContext } from "@inflexa-ai/harness";
import { checkChatPart, isKnownPartFrame, toChatFrame } from "@inflexa-ai/harness/contracts/chat-frame.js";
import { resolveReportAssetFromInstallation } from "@inflexa-ai/harness/report-render/asset-lookup.js";
import type { Querier } from "@inflexa-ai/harness/state/db.js";
import { createShowTool } from "@inflexa-ai/harness/tools/display/show.js";
import { Hono } from "hono";
import { errAsync, okAsync } from "neverthrow";
import { z } from "zod";

import type { ServerBootState } from "../../../api/server.ts";
import { addItems, createProject, insertAnchor, updateAnalysisProject, writeSourceState } from "../../../db/primary_mutation.ts";
import { env } from "../../../lib/env.ts";
import { harnessLogger } from "../../../lib/log.ts";
import { asStr256 } from "../../../lib/types.ts";
import { workspaceRootForAnalysisId } from "../../../modules/analysis/output.ts";
import { writeMarker } from "../../../modules/anchor/marker.ts";
import { freshDb, insertTestAnalysis } from "../../../test_support/db.ts";
import { SPEC_FILE_TYPES } from "../../../test_support/file_types.ts";
import { jsonBody } from "../../../test_support/response_body.ts";
import type { ServerBoot } from "../../boot.ts";
import type { OpenTarget } from "../../../types/session.ts";
import type { PoolRuntime, ServerEnv } from "../../http.ts";
import { DEFAULT_AGENT_PATH_OPTS, prunePreviews, readSessionOf } from "../../../modules/harness/artifact_open.ts";
import { readFileReference } from "../../../modules/harness/chat_printer.ts";
import { keyedDiskFiles } from "../../../modules/harness/disk_file_keys.ts";
import { resolveWorkspaceRootPort } from "../../../modules/project/legacy_inputs.ts";
import { resolveProjectViewPort } from "../../../modules/project/project.ts";
import * as rules from "../../../modules/staging/rules.ts";
import { buildToolContext } from "../../../test_support/builders.ts";
import { artifactRoutes, DEFAULT_ARTIFACT_ROUTES_OPTS, type ArtifactRoutesOpts } from "../artifacts.ts";
import { DEFAULT_FS_ROUTE_OPTS, fsRoutes } from "../fs.ts";
import { readRuntime } from "../../../test_support/fake_pool.ts";
import { anyOf } from "../../../test_support/matchers.ts";
import { NO_PROOF } from "../../../test_support/source_store.ts";

// The route alone, mounted at its path with no bearer check and no analysis guard: `app.test.ts` covers
// those. A test that computes on a body parses the fields that it reads. A key beyond them stays on the parsed value.
const resolvedBody = z.looseObject({
    entries: z.array(
        z.looseObject({
            path: z.string().nullable(),
            action: z.string().optional(),
            folder: z.string().optional(),
            error: z.looseObject({ type: z.string() }).optional(),
        }),
    ),
});
/** The targets of the card that `show` gives for `path`, read from its frame as a client reads it. */
async function shownTargets(analysisId: string, path: string): Promise<OpenTarget[]> {
    const session = readSessionOf(analysisId);
    if (session === null) throw new Error("the analysis has no session");
    const frames: unknown[] = [];
    const ctx: ToolContext = { ...buildToolContext(session), emit: (event) => void frames.push(toChatFrame(event, session.provenance)) };
    const roots = { resolveWorkspaceRoot: resolveWorkspaceRootPort, resolveProjectView: resolveProjectViewPort, logger: harnessLogger("server") };
    const workspaceFs = createWorkspaceFilesystem({ ...roots, files: keyedDiskFiles(roots) });
    const show = createShowTool({ pool: standInPool, workspaceFs, resolveAsset: resolveReportAssetFromInstallation });
    (await show.execute({ views: [{ view: { kind: "table", path } }] }, ctx))._unsafeUnwrap();
    const checked = checkChatPart(frames[0]);
    if (!checked.ok || !isKnownPartFrame(checked.frame) || checked.frame.type !== "data-file-reference") throw new Error("the tool showed no file card");
    return readFileReference(checked.frame).entries.map((entry) => entry.target);
}

const listBody = z.looseObject({
    artifacts: z.array(
        z.looseObject({ path: z.string(), role: z.string(), kind: z.string().nullable(), language: z.string(), absolutePath: z.string().nullable() }),
    ),
    total: z.number(),
    extensionCounts: z.array(z.json()),
});

const identity = { version: "0.0.0-test", apiVersion: 1, startedAt: "2026-10-02T00:00:00.000Z" } as const;
// The routes only pass the pool to the injected read, thus a stand-in that rejects each query is enough.
const standInPool: Querier = { query: () => Promise.reject(new Error("the route must not query the pool")) };
const runtime: PoolRuntime = readRuntime(standInPool);

const readyBoot: ServerBoot<PoolRuntime> = {
    state: () => ({ ...identity, phase: "ready", connection: { provider: "anthropic", mode: "cliproxy", model: "m" } }),
    runtime: () => runtime,
    start: () => Promise.resolve(),
};

const startingState: ServerBootState = { ...identity, phase: "starting", boot: { attemptStartedAt: identity.startedAt, step: null, done: [] } };
const startingBoot: ServerBoot<PoolRuntime> = { state: () => startingState, runtime: () => null, start: () => Promise.resolve() };

/** The previews dir of this file: the real ReadAccess and a real copy, with the copies in a folder of the test. */
const PREVIEWS = join(realpathSync(mkdtempSync(join(tmpdir(), "inflexa-previews-"))), "previews");

afterAll(() => {
    rmSync(join(PREVIEWS, ".."), { recursive: true, force: true });
});

function appWith(
    opts: Pick<ArtifactRoutesOpts, "listArtifacts"> & Partial<Pick<ArtifactRoutesOpts, "readNotes">>,
    boot: ServerBoot<PoolRuntime> = readyBoot,
): Hono<ServerEnv> {
    const routes = artifactRoutes(boot, { readNotes: () => okAsync(new Map()), ...opts, agentPath: { ...DEFAULT_AGENT_PATH_OPTS, previewsDir: PREVIEWS } });
    return new Hono<ServerEnv>().route("/api/v1/analyses/:analysisId/artifacts", routes);
}

const UNEXPECTED: Pick<ArtifactRoutesOpts, "listArtifacts" | "readNotes"> = {
    listArtifacts: () => {
        throw new Error("the test did not expect a call of listArtifacts");
    },
    readNotes: () => {
        throw new Error("the test did not expect a call of readNotes");
    },
};

// The resolve route needs no runtime and no harness read, thus a boot that never gets ready serves it.
const app = appWith(UNEXPECTED, startingBoot);

const created: string[] = [];

/** Seed a resolvable analysis (anchor marker + rows) in its own folder and project, and return its workspace root, made on disk. */
async function seedAnalysis(analysisId: string, projectId = "p1"): Promise<string> {
    // The canonical path, because the list route joins the canonical workspace root and macOS reaches `tmpdir()` through a link.
    const home = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-artifact-route-")));
    created.push(home);
    const anchorId = `anchor-${analysisId}`;
    (await writeMarker(home, anchorId))._unsafeUnwrap();
    insertAnchor({ id: anchorId, createdAt: 1, updatedAt: 1, cachedPath: home, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
    insertTestAnalysis({ id: analysisId, createdAt: 1, updatedAt: 1, name: asStr256(analysisId), slug: "a", anchorId, projectId });
    const root = (await workspaceRootForAnalysisId(analysisId))._unsafeUnwrap();
    mkdirSync(root, { recursive: true });
    return root;
}

async function resolve(analysisId: string, entries: unknown[], materialize: boolean): Promise<Response> {
    return app.request(`/api/v1/analyses/${analysisId}/artifacts/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ entries, materialize }),
    });
}

beforeEach(() => {
    freshDb();
});

afterEach(() => {
    for (const dir of created) rmSync(dir, { recursive: true, force: true });
    created.length = 0;
});

describe("POST {A}/artifacts/resolve", () => {
    const chart: OpenTarget = { kind: "echart", presId: "pres-0123abcd", spec: { series: [{ type: "bar" }] } };

    test("without `materialize`, each entry gets its path and its degraded mark, in order, and nothing is written", async () => {
        const root = await seedAnalysis("ana-1");
        mkdirSync(join(root, "runs"), { recursive: true });
        writeFileSync(join(root, "runs", "out.csv"), "a,b\n");

        const response = await resolve(
            "ana-1",
            [
                { kind: "workspace-file", path: "runs/out.csv" },
                { kind: "workspace-file", path: "runs/gone.csv" },
                chart,
                { kind: "unavailable", reason: "preview failed" },
            ],
            false,
        );

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toHaveProperty("entries", [
            { kind: "workspace-file", path: join(root, "runs", "out.csv"), degraded: false },
            { kind: "workspace-file", path: join(root, "runs", "gone.csv"), degraded: true },
            // An echart file is made on open, thus its absence is not a fault.
            { kind: "echart", path: join(root, "presentations", "pres-0123abcd.html"), degraded: false },
            { kind: "unavailable", path: null, degraded: true },
        ]);
        expect(existsSync(join(root, "presentations"))).toBe(false);
    });

    test("with `materialize`, the echart file is written, and an entry that cannot open names why", async () => {
        const root = await seedAnalysis("ana-1");

        const response = await resolve(
            "ana-1",
            [chart, { kind: "workspace-file", path: "runs/gone.csv" }, { kind: "unavailable", reason: "preview failed" }],
            true,
        );

        const { entries } = resolvedBody.parse(await jsonBody(response));
        // A chart card is an HTML shell, and a browser runs the script of an `html` file, thus the card is revealed.
        expect(entries[0]).toEqual({
            kind: "echart",
            path: join(root, "presentations", "pres-0123abcd.html"),
            degraded: false,
            action: "reveal",
            folder: root,
        });
        expect(existsSync(join(root, "presentations", "pres-0123abcd.html"))).toBe(true);
        expect(entries[1]?.error).toEqual({ type: "missing", path: join(root, "runs", "gone.csv") });
        expect(entries[2]?.error).toEqual({ type: "unavailable", reason: "preview failed" });
    });

    test("a workspace path that leaves the workspace resolves nowhere and is degraded", async () => {
        await seedAnalysis("ana-1");

        for (const materialize of [false, true]) {
            const response = await resolve("ana-1", [{ kind: "workspace-file", path: "../../outside.txt" }], materialize);
            const [entry] = resolvedBody.parse(await jsonBody(response)).entries;
            expect(entry).toMatchObject({ path: null, degraded: true });
            if (materialize) expect(entry?.error?.type).toBe("unavailable");
        }
    });

    test("a symbolic link resolves nowhere and is degraded, also one that stays inside the workspace", async () => {
        const root = await seedAnalysis("ana-1");
        const outside = mkdtempSync(join(tmpdir(), "inflexa-artifact-outside-"));
        created.push(outside);
        writeFileSync(join(outside, "secret.txt"), "TOP-SECRET");
        mkdirSync(join(root, "runs", "R", "A"), { recursive: true });
        writeFileSync(join(root, "runs", "R", "A", "real.csv"), "a\n");
        symlinkSync(join(outside, "secret.txt"), join(root, "runs", "R", "A", "leak.txt"));
        symlinkSync(outside, join(root, "runs", "R", "A", "linked"));
        symlinkSync(join(root, "runs", "R", "A", "real.csv"), join(root, "runs", "R", "A", "alias.csv"));

        for (const materialize of [false, true]) {
            const response = await resolve(
                "ana-1",
                ["leak.txt", "linked/secret.txt", "alias.csv"].map((name) => ({ kind: "workspace-file", path: `runs/R/A/${name}` })),
                materialize,
            );
            for (const entry of resolvedBody.parse(await jsonBody(response)).entries) {
                expect(entry).toMatchObject({ path: null, degraded: true });
                if (materialize) expect(entry.error).toEqual({ type: "unavailable", reason: "the path is not inside the analysis or its project" });
            }
        }
        expect(existsSync(PREVIEWS) ? readdirSync(PREVIEWS) : []).toEqual([]);
    });

    test("a folder reveals its real path with the step folder, and an absent file is missing", async () => {
        const root = await seedAnalysis("ana-1");
        mkdirSync(join(root, "runs", "R", "A", "figures"), { recursive: true });

        const response = await resolve(
            "ana-1",
            [
                { kind: "workspace-file", path: "runs/R/A/figures" },
                { kind: "workspace-file", path: "runs/R/A/gone.csv" },
            ],
            true,
        );

        const { entries } = resolvedBody.parse(await jsonBody(response));
        expect(entries[0]).toEqual({
            kind: "workspace-file",
            path: join(root, "runs", "R", "A", "figures"),
            degraded: false,
            action: "reveal",
            folder: join(root, "runs", "R", "A"),
        });
        expect(entries[1]).toEqual({
            kind: "workspace-file",
            path: join(root, "runs", "R", "A", "gone.csv"),
            degraded: true,
            error: { type: "missing", path: join(root, "runs", "R", "A", "gone.csv") },
        });
    });

    test("only a document of the list opens, from a private copy, also with an extension in upper case; each other file is revealed", async () => {
        const root = await seedAnalysis("ana-1");
        const step = join(root, "runs", "R", "A");
        mkdirSync(join(step, "work"), { recursive: true });
        const names = ["volcano.PNG", "report.pdf", "notes.md", "page.html", "plot.svg", "de.csv", "sheet.xlsx", "x.command"];
        for (const name of names) writeFileSync(join(step, "work", name), "x");
        chmodSync(join(step, "work", "x.command"), 0o755);

        const response = await resolve(
            "ana-1",
            names.map((name) => ({ kind: "workspace-file", path: `runs/R/A/work/${name}` })),
            true,
        );

        const { entries } = resolvedBody.parse(await jsonBody(response));
        expect(entries.map((entry) => entry.action)).toEqual(["open", "open", "open", "reveal", "reveal", "reveal", "reveal", "reveal"]);
        for (const entry of entries.slice(0, 3)) {
            expect(entry.path ?? "").toStartWith(`${PREVIEWS}/`);
            expect(entry.folder).toBe(join(entry.path ?? "", ".."));
        }
        expect(entries.slice(3).map((entry) => [entry.path, entry.folder])).toEqual(names.slice(3).map((name) => [join(step, "work", name), step]));
    });

    test("scenario: a document of an agent opens from a private copy that keeps the bytes of the decision", async () => {
        const root = await seedAnalysis("ana-1");
        const figures = join(root, "runs", "r1", "s1", "figures");
        mkdirSync(figures, { recursive: true });
        writeFileSync(join(figures, "volcano.pdf"), "%PDF decided");
        writeFileSync(join(figures, "other.pdf"), "%PDF other");

        const [entry] = resolvedBody.parse(
            await jsonBody(resolve("ana-1", [{ kind: "workspace-file", path: "runs/r1/s1/figures/volcano.pdf" }], true)),
        ).entries;
        const original = statSync(join(figures, "volcano.pdf")).ino;
        rmSync(join(figures, "volcano.pdf"));
        symlinkSync(join(figures, "other.pdf"), join(figures, "volcano.pdf"));

        const preview = entry?.path ?? "";
        expect(entry?.action).toBe("open");
        expect(statSync(preview).ino).not.toBe(original);
        expect(preview).toStartWith(`${PREVIEWS}/`);
        expect(readFileSync(preview, "utf8")).toBe("%PDF decided");
        expect(statSync(preview).mode & 0o777).toBe(0o444);
        expect(statSync(join(preview, "..")).mode & 0o777).toBe(0o700);
    });

    test("scenario: an agent name with a command character opens from a clean name", async () => {
        const root = await seedAnalysis("ana-1");
        mkdirSync(join(root, "runs", "r1", "s1", "figures"), { recursive: true });
        writeFileSync(join(root, "runs", "r1", "s1", "figures", "x&calc&y.PDF"), "%PDF");

        const [entry] = resolvedBody.parse(
            await jsonBody(resolve("ana-1", [{ kind: "workspace-file", path: "runs/r1/s1/figures/x&calc&y.PDF" }], true)),
        ).entries;

        const name = (entry?.path ?? "").split("/").at(-1) ?? "";
        expect(name.startsWith("x_calc_y-") && name.endsWith(".pdf")).toBe(true);
        expect(name).toHaveLength("x_calc_y-".length + 8 + ".pdf".length);
    });

    test("scenario: a project file of a card opens the original, and shows the bytes of the original", async () => {
        const root = await seedAnalysis("ana-1");
        // The folder of the anchor holds the workspace at `.inflexa/analyses/a`.
        const data = join(root, "..", "..", "..", "trial-data");
        mkdirSync(data);
        writeFileSync(join(data, "counts.csv"), "edited after the pass");
        writeFileSync(join(data, "notes.md"), "# notes");
        const outcome = addItems(
            "p1",
            [{ id: "0193a2b4-0000-7000-8000-000000000001", path: realpathSync(data), isDir: true }],
            randomUUIDv7(),
            new Set(),
        )._unsafeUnwrap();
        const sourceId = outcome.sourceId ?? "";
        writeSourceState(sourceId, { stagedBytes: 1, reportJson: "{}", ...NO_PROOF, items: [] })._unsafeUnwrap();
        // The item `trial-data` stages its tree under its entry.
        const staged = join(env.sourcesDir, sourceId, "files", "trial-data");
        mkdirSync(staged, { recursive: true });
        writeFileSync(join(staged, "counts.csv"), "staged");
        writeFileSync(join(staged, "notes.md"), "# notes");

        const display = resolvedBody.parse(
            await jsonBody(resolve("ana-1", await shownTargets("ana-1", `/project/${sourceId}/trial-data/counts.csv`), false)),
        ).entries;
        expect(display).toEqual([{ kind: "workspace-file", path: join(realpathSync(data), "counts.csv"), degraded: false }]);

        const { entries } = resolvedBody.parse(
            await jsonBody(
                resolve(
                    "ana-1",
                    ["counts.csv", "notes.md", "gone.csv"].map((name) => ({ kind: "workspace-file", path: `/project/${sourceId}/trial-data/${name}` })),
                    true,
                ),
            ),
        );
        expect(entries[0]).toEqual({
            kind: "workspace-file",
            path: join(realpathSync(data), "counts.csv"),
            degraded: false,
            action: "reveal",
            folder: realpathSync(data),
        });
        expect(readFileSync(entries[0]?.path ?? "", "utf8")).toBe("edited after the pass");
        // A document of the person opens in place, because no agent writes the folder of a source.
        expect(entries[1]).toMatchObject({ path: join(realpathSync(data), "notes.md"), action: "open" });
        expect(entries[2]).toEqual({
            kind: "workspace-file",
            path: join(realpathSync(data), "gone.csv"),
            degraded: true,
            error: { type: "missing", path: join(realpathSync(data), "gone.csv") },
        });
    });

    test("R8: a sibling file reference refuses as out_of_scope once that sibling moves to another project", async () => {
        await seedAnalysis("ana-1", "p1");
        const siblingRoot = await seedAnalysis("ana-2", "p1");
        mkdirSync(join(siblingRoot, "runs", "r1"), { recursive: true });
        writeFileSync(join(siblingRoot, "runs", "r1", "de.csv"), "gene,lfc\nTP53,2\n");

        const before = resolvedBody.parse(await jsonBody(resolve("ana-1", [{ kind: "workspace-file", path: "/ana-2/runs/r1/de.csv" }], true))).entries;
        expect(before[0]).toMatchObject({ path: join(siblingRoot, "runs", "r1", "de.csv"), degraded: false, action: "reveal" });

        const p2 = createProject({ name: asStr256("other-project"), description: null, tags: [] })._unsafeUnwrap().id;
        updateAnalysisProject("ana-2", p2)._unsafeUnwrap();

        const afterDisplay = resolvedBody.parse(await jsonBody(resolve("ana-1", [{ kind: "workspace-file", path: "/ana-2/runs/r1/de.csv" }], false))).entries;
        expect(afterDisplay[0]).toEqual({ kind: "workspace-file", path: null, degraded: true });

        const afterOpen = resolvedBody.parse(await jsonBody(resolve("ana-1", [{ kind: "workspace-file", path: "/ana-2/runs/r1/de.csv" }], true))).entries;
        expect(afterOpen[0]).toEqual({
            kind: "workspace-file",
            path: null,
            degraded: true,
            error: { type: "unavailable", reason: "the path is not inside the analysis or its project" },
        });
    });

    test("the original of an item whose stored path is now a link opens nothing, the same as its next pass", async () => {
        const root = await seedAnalysis("ana-1");
        const data = join(root, "..", "..", "..", "trial-data");
        mkdirSync(data);
        writeFileSync(join(data, "counts.csv"), "x");
        const stored = realpathSync(data);
        const outcome = addItems("p1", [{ id: "0193a2b4-0000-7000-8000-000000000002", path: stored, isDir: true }], randomUUIDv7(), new Set())._unsafeUnwrap();
        const sourceId = outcome.sourceId ?? "";
        writeSourceState(sourceId, { stagedBytes: 1, reportJson: "{}", ...NO_PROOF, items: [] })._unsafeUnwrap();
        // The item `trial-data` stages its tree under its entry.
        const staged = join(env.sourcesDir, sourceId, "files", "trial-data");
        mkdirSync(staged, { recursive: true });
        writeFileSync(join(staged, "counts.csv"), "x");
        // A person moves the folder and leaves a link at its stored path.
        renameSync(stored, `${stored}-moved`);
        symlinkSync(`${stored}-moved`, stored);

        const { entries } = resolvedBody.parse(
            await jsonBody(resolve("ana-1", [{ kind: "workspace-file", path: `/project/${sourceId}/trial-data/counts.csv` }], true)),
        );

        expect(entries).toEqual([
            { kind: "workspace-file", path: join(stored, "counts.csv"), degraded: true, error: { type: "missing", path: join(stored, "counts.csv") } },
        ]);
    });

    test("the original of an item whose folder is another one after its check opens nothing", async () => {
        const root = await seedAnalysis("ana-1");
        const home = realpathSync(join(root, "..", "..", ".."));
        const [stored, other] = [join(home, "trial-data"), join(home, "other")];
        const added = addItems("p1", [{ id: randomUUIDv7(), path: stored, isDir: true }], randomUUIDv7(), new Set())._unsafeUnwrap();
        const sourceId = added.sourceId ?? "";
        writeSourceState(sourceId, { stagedBytes: 1, reportJson: "{}", ...NO_PROOF, items: [] })._unsafeUnwrap();
        for (const dir of [stored, other, join(env.sourcesDir, sourceId, "files", "trial-data")]) {
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, "counts.csv"), "x");
        }
        const { checkSourcePath } = rules;
        const check = spyOn(rules, "checkSourcePath").mockImplementation(async (request, folders) => {
            const checked = await checkSourcePath(request, folders);
            renameSync(stored, `${stored}-before`);
            symlinkSync(other, stored);
            return checked;
        });
        onTestFinished(() => check.mockRestore());

        const { entries } = resolvedBody.parse(
            await jsonBody(resolve("ana-1", [{ kind: "workspace-file", path: `/project/${sourceId}/trial-data/counts.csv` }], true)),
        );

        expect(check).toHaveBeenCalledTimes(1);
        expect(entries).toEqual([
            { kind: "workspace-file", path: join(stored, "counts.csv"), degraded: true, error: { type: "missing", path: join(stored, "counts.csv") } },
        ]);
    });

    test("a resolve that writes files takes at most 64 entries", async () => {
        await seedAnalysis("ana-1");
        const many = Array.from({ length: 65 }, (_, index) => ({ kind: "workspace-file", path: `runs/r1/s1/x${index}.png` }));

        expect((await resolve("ana-1", many, true)).status).toBe(400);
        expect((await resolve("ana-1", many, false)).status).toBe(200);
    });

    test("scenario: a path of another project is refused, and a path of an analysis of the same project is revealed", async () => {
        const root = await seedAnalysis("ana-1");
        const sibling = await seedAnalysis("ana-2");
        const stranger = await seedAnalysis("ana-9", "p9");
        for (const tree of [root, sibling, stranger]) {
            mkdirSync(join(tree, "runs", "r1", "s1", "output"), { recursive: true });
            writeFileSync(join(tree, "runs", "r1", "s1", "output", "x.csv"), "x");
        }

        const { entries } = resolvedBody.parse(
            await jsonBody(
                resolve(
                    "ana-1",
                    ["ana-9", "ana-2"].map((id) => ({ kind: "workspace-file", path: `/${id}/runs/r1/s1/output/x.csv` })),
                    true,
                ),
            ),
        );

        expect(entries[0]).toMatchObject({ path: null, degraded: true, error: { type: "unavailable" } });
        expect(entries[1]).toEqual({
            kind: "workspace-file",
            path: join(sibling, "runs", "r1", "s1", "output", "x.csv"),
            degraded: false,
            action: "reveal",
            folder: join(sibling, "runs", "r1", "s1"),
        });
    });

    test("an analysis that SQLite does not hold resolves each entry to `unresolved`", async () => {
        const response = await resolve("no-such-analysis", [{ kind: "workspace-file", path: "runs/out.csv" }], true);

        const [entry] = resolvedBody.parse(await jsonBody(response)).entries;
        expect(entry).toEqual({ kind: "workspace-file", path: null, degraded: true, error: { type: "unresolved" } });
    });

    test("a presentation id that is not `pres-` and a digest is 400 `validation_error`, and writes nothing", async () => {
        const root = await seedAnalysis("ana-1");

        const response = await resolve("ana-1", [{ kind: "svg", presId: "../../escape", markup: "<svg/>" }], true);

        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: "validation_error" });
        expect(existsSync(join(root, "presentations"))).toBe(false);
    });

    test("a presentation id needs `pres-` and a non-empty body of ASCII letters, digits, `_`, and `-`", async () => {
        const root = await seedAnalysis("ana-1");

        for (const presId of ["pres-", "Pres-abc", "pres-a b", "pres-a\n", "pres-a.b", "pres-a/b", "pres-caf\u00e9", "pres-\u{1f600}", "abc"]) {
            const response = await resolve("ana-1", [{ kind: "svg", presId, markup: "<svg/>" }], true);
            expect({ presId, status: response.status }).toEqual({ presId, status: 400 });
            expect(await response.json()).toMatchObject({ error: "validation_error" });
        }
        expect(existsSync(join(root, "presentations"))).toBe(false);

        const good = await resolve("ana-1", [{ kind: "svg", presId: "pres-aZ09_-x", markup: "<svg/>" }], true);
        expect(good.status).toBe(200);
    });
});

describe("GET {A}/artifacts", () => {
    const listed = {
        path: "runs/r1/s1/figures/Volcano.png",
        size: 2048,
        fileType: "figure",
        role: "step_output",
        runId: "r1",
        stepId: "s1",
        ownerKind: "run",
        threadId: null,
        createdAt: "2026-10-01T00:00:00.000Z",
        template: null,
        dataset: null,
        linkTarget: null,
        isResult: true,
    } as const;
    const entry = { ...listed, fileKey: null } as const;

    /** The routes over a read that records its queries and gives `page`. */
    function listing(page: ArtifactPage = { entries: [entry], total: 1, results: 1, extensionCounts: [{ extension: "png", count: 1 }] }): {
        app: Hono<ServerEnv>;
        reads: { analysisId: string; query: ArtifactPageQuery }[];
    } {
        const reads: { analysisId: string; query: ArtifactPageQuery }[] = [];
        const routes = appWith({
            listArtifacts: (_pool, analysisId, query) => {
                reads.push({ analysisId, query });
                return okAsync(page);
            },
        });
        return { app: routes, reads };
    }

    test("gives the page in the list shape, and sends the filters with the default sort", async () => {
        const { app: routes, reads } = listing({ entries: [entry], total: 2, results: 1, extensionCounts: [{ extension: "png", count: 2 }] });

        const response = await routes.request("/api/v1/analyses/a1/artifacts?fileType=figure&q=volcano&runId=r1&stepId=s1");
        const list = await jsonBody(response);

        expect(response.status).toBe(200);
        expect(list).toEqual({
            artifacts: [{ ...listed, absolutePath: null, kind: "figure", language: "text", note: null }],
            total: 2,
            page: 0,
            perPage: 100,
            hasMore: false,
            results: 1,
            extensionCounts: [{ extension: "png", count: 2 }],
        });
        expect(reads).toEqual([
            { analysisId: "a1", query: { fileType: "figure", q: "volcano", runId: "r1", stepId: "s1", sort: "path", limit: 100, offset: 0 } },
        ]);
    });

    test("gives the dataset of a store that a step wrote", async () => {
        const dataset = { kind: "zarr", files: 21, sizeBytes: 210, otherFiles: false } as const;
        const store = { ...entry, path: "runs/r1/s1/work/output/cells.zarr", dataset };
        const app = appWith({ listArtifacts: () => okAsync({ entries: [entry, store], total: 2, results: 1, extensionCounts: [] }) });

        const list = listBody.parse(await jsonBody(app.request("/api/v1/analyses/a1/artifacts")));

        expect(list.artifacts.map((row) => row["dataset"])).toEqual([null, dataset]);
    });

    test("gives each row the kind and the language of its file name, and null and text for a name that the map does not know", async () => {
        const expected = [...SPEC_FILE_TYPES, ["notes.xyz", null, "text"] as const];
        const entries = expected.map(([name]) => ({ ...entry, path: `runs/r1/s1/output/${name}` }));
        const { app: routes } = listing({ entries, total: entries.length, results: 1, extensionCounts: [] });

        const list = listBody.parse(await jsonBody(routes.request("/api/v1/analyses/a1/artifacts")));

        expect(list.artifacts.map((row) => [row.path, row.kind, row.language])).toEqual(
            expected.map(([name, kind, language]) => [`runs/r1/s1/output/${name}`, kind, language]),
        );
    });

    test("gives each entry its absolute path under the canonical workspace root", async () => {
        const root = await seedAnalysis("ana-1");
        const second = { ...entry, path: "runs/r1/s1/output/de.csv" };
        const { app: routes } = listing({ entries: [entry, second], total: 2, results: 1, extensionCounts: [] });

        const response = await routes.request("/api/v1/analyses/ana-1/artifacts");
        const list = listBody.parse(await jsonBody(response));

        expect(response.status).toBe(200);
        expect(list.artifacts.map((item) => item.path)).toEqual([entry.path, second.path]);
        expect(list.artifacts.map((item) => item.absolutePath)).toEqual([join(root, entry.path), join(root, second.path)]);
        expect(root).toBe(realpathSync(root));
    });

    test("the absolute path of an entry reads the bytes of the file through `fs/read`", async () => {
        const root = await seedAnalysis("ana-1");
        const figure = { ...entry, path: "runs/r1/s1/figures/volcano.png" };
        mkdirSync(join(root, "runs", "r1", "s1", "figures"), { recursive: true });
        const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
        writeFileSync(join(root, figure.path), bytes);
        const { app: routes } = listing({ entries: [figure], total: 1, results: 1, extensionCounts: [] });
        const list = listBody.parse(await jsonBody(routes.request("/api/v1/analyses/ana-1/artifacts")));
        const absolutePath = list.artifacts[0]?.absolutePath;
        expect(absolutePath).toBe(join(root, figure.path));

        const reader = new Hono<ServerEnv>().route("/api/v1/fs", fsRoutes(startingBoot, { ...DEFAULT_FS_ROUTE_OPTS, acquireLock: () => ({ acquired: true }) }));
        const response = await reader.request(`/api/v1/fs/read?path=${encodeURIComponent(absolutePath ?? "")}&analysisId=ana-1`);

        expect(response.status).toBe(200);
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    });

    test("gives the canonical workspace root when the stored anchor path goes through a symbolic link", async () => {
        const real = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-artifact-real-")));
        const link = join(realpathSync(mkdtempSync(join(tmpdir(), "inflexa-artifact-link-"))), "home");
        created.push(real, join(link, ".."));
        symlinkSync(real, link);
        mkdirSync(join(real, ".inflexa", "analyses", "a"), { recursive: true });
        (await writeMarker(real, "A1"))._unsafeUnwrap();
        insertAnchor({ id: "A1", createdAt: 1, updatedAt: 1, cachedPath: link, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis({ id: "ana-1", createdAt: 1, updatedAt: 1, name: asStr256("A"), slug: "a", anchorId: "A1", projectId: "p1" });
        const { app: routes } = listing();

        const list = listBody.parse(await jsonBody(routes.request("/api/v1/analyses/ana-1/artifacts")));

        expect(list.artifacts[0]?.absolutePath).toBe(join(real, ".inflexa", "analyses", "a", entry.path));
    });

    test("gives a null absolute path for each entry, with status 200, when the analysis has no workspace folder", async () => {
        const { app: routes } = listing({ entries: [entry, { ...entry, path: "runs/r1/s1/output/de.csv" }], total: 2, results: 1, extensionCounts: [] });

        const response = await routes.request("/api/v1/analyses/no-such-analysis/artifacts");
        const list = listBody.parse(await jsonBody(response));

        expect(response.status).toBe(200);
        expect(list.artifacts.map((item) => item.absolutePath)).toEqual([null, null]);
        expect(list.total).toBe(2);
    });

    test("gives a null absolute path when the anchor folder is gone", async () => {
        const root = await seedAnalysis("ana-1");
        rmSync(join(root, "..", "..", ".."), { recursive: true, force: true });
        const { app: routes } = listing();

        const response = await routes.request("/api/v1/analyses/ana-1/artifacts");

        expect(response.status).toBe(200);
        expect(listBody.parse(await jsonBody(response)).artifacts.map((item) => item.absolutePath)).toEqual([null]);
    });

    test("sends one read with the limit and the offset of the page", async () => {
        const { app: routes, reads } = listing();

        await routes.request("/api/v1/analyses/a1/artifacts?page=2&perPage=50&sort=recent");

        expect(reads).toEqual([{ analysisId: "a1", query: { sort: "recent", limit: 50, offset: 100 } }]);
    });

    test("an empty filter value and an empty sort are no filter and the default sort", async () => {
        const { app: routes, reads } = listing();

        const response = await routes.request("/api/v1/analyses/a1/artifacts?runId=&stepId=&fileType=&q=&sort=");

        expect(response.status).toBe(200);
        expect(reads).toEqual([{ analysisId: "a1", query: { sort: "path", limit: 100, offset: 0 } }]);
    });

    test("`path` reaches the read unchanged, with its case and its characters", async () => {
        const { app: routes, reads } = listing();

        await routes.request("/api/v1/analyses/a1/artifacts?path=runs/r1/s1/output/De%20Result.CSV");

        expect(reads).toEqual([{ analysisId: "a1", query: { path: "runs/r1/s1/output/De Result.CSV", sort: "path", limit: 100, offset: 0 } }]);
    });

    test("`extension` reaches the read as a list with the case folded, the spaces trimmed, and the empty members dropped", async () => {
        const { app: routes, reads } = listing();

        await routes.request("/api/v1/analyses/a1/artifacts?runId=r1&extension=png,%20SVG,");

        expect(reads).toEqual([{ analysisId: "a1", query: { runId: "r1", extensions: ["png", "svg"], sort: "path", limit: 100, offset: 0 } }]);
        expect(Object.hasOwn(reads[0]?.query ?? {}, "extensions")).toBe(true);
    });

    test.each(["", ",", "%20,%20%20,"])("an `extension` value %p with no member gives no `extensions`", async (value) => {
        const { app: routes, reads } = listing();

        const response = await routes.request(`/api/v1/analyses/a1/artifacts?extension=${value}`);

        expect(response.status).toBe(200);
        expect(reads).toHaveLength(1);
        expect(reads[0]?.query).not.toHaveProperty("extensions");
    });

    test("scenario: The results of an analysis", async () => {
        const row = (name: string, isResult: boolean) => ({ ...entry, path: `runs/r1/s1/output/${name}`, isResult });
        const entries = [row("de.csv", true), row("de.py", false), row("params.json", false), row("volcano.html", true)];
        const { app: routes } = listing({ entries, total: 4, results: 2, extensionCounts: [] });

        const list = z
            .looseObject({ total: z.number(), results: z.number(), artifacts: z.array(z.looseObject({ path: z.string(), isResult: z.boolean() })) })
            .parse(await jsonBody(routes.request("/api/v1/analyses/a1/artifacts")));

        expect([list.total, list.results]).toEqual([4, 2]);
        expect(list.artifacts.map(({ path, isResult }) => ({ path, isResult }))).toEqual(entries.map(({ path, isResult }) => ({ path, isResult })));
    });

    test("a rendered script carries the template that rendered it", async () => {
        const template = { template: "tpl-qc-eda@1.4.0", label: "QC", method: { id: "M-0001", label: "VST and PCA" }, environmentMatch: "exact" };
        const script = { ...entry, path: "runs/r1/s1/work/qc.R", fileType: "script", template };
        const { app: routes } = listing({ entries: [script], total: 1, results: 1, extensionCounts: [{ extension: "r", count: 1 }] });

        const list = z
            .looseObject({ artifacts: z.array(z.looseObject({ template: z.json() })) })
            .parse(await jsonBody(routes.request("/api/v1/analyses/a1/artifacts")));

        expect(list.artifacts.map((artifact) => artifact.template)).toEqual([template]);
    });

    test("`extensionCounts` of the read rides the response, with the `null` entry last, and it does not depend on the page", async () => {
        const extensionCounts = [
            { extension: "csv", count: 1 },
            { extension: "png", count: 2 },
            { extension: null, count: 1 },
        ];
        const { app: routes } = listing({ entries: [entry], total: 4, results: 1, extensionCounts });

        const list = listBody.parse(await jsonBody(routes.request("/api/v1/analyses/a1/artifacts?runId=r1&perPage=1")));

        expect(list.artifacts).toHaveLength(1);
        expect(list).toMatchObject({ total: 4, perPage: 1, hasMore: true });
        expect(list.extensionCounts).toEqual(extensionCounts);
    });

    test("400 `validation_error` for `role=input`, because the inputs are not in the ledger", async () => {
        const response = await appWith(UNEXPECTED).request("/api/v1/analyses/a1/artifacts?role=input");

        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
            error: "validation_error",
            details: { fieldErrors: { role: ["must be step_output, step_summary, or synthesis"] } },
        });
    });

    test("400 `validation_error` for a sort value that is not path or recent, with no read", async () => {
        const response = await appWith(UNEXPECTED).request("/api/v1/analyses/a1/artifacts?sort=size");

        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: "validation_error", details: { fieldErrors: { sort: anyOf(Array) } } });
    });

    test.each(["step_output", "step_summary", "synthesis"] as const)(
        "`role=%s` reaches the read, and the filter rides with the other filters",
        async (role) => {
            const { app: routes, reads } = listing();

            const response = await routes.request(`/api/v1/analyses/a1/artifacts?role=${role}&runId=r1`);

            expect(response.status).toBe(200);
            expect(reads).toEqual([{ analysisId: "a1", query: { runId: "r1", role, sort: "path", limit: 100, offset: 0 } }]);
        },
    );

    test("`role=step_output` gives the run outputs, and `total` is the count of the read", async () => {
        const outputs = [
            entry,
            { ...entry, path: "runs/r1/s1/output/de.csv", fileType: "output" },
            { ...entry, path: "runs/r2/s1/output/de.csv", runId: "r2" },
        ];
        const { app: routes } = listing({
            entries: outputs,
            total: 3,
            results: 3,
            extensionCounts: [
                { extension: "csv", count: 2 },
                { extension: "png", count: 1 },
            ],
        });

        const list = listBody.parse(await jsonBody(routes.request("/api/v1/analyses/a1/artifacts?role=step_output")));

        expect(list.artifacts.map((item) => item.role)).toEqual(["step_output", "step_output", "step_output"]);
        expect(list.total).toBe(3);
    });

    test("a file of a report session names its session", async () => {
        const table = {
            ...entry,
            path: "report-sessions/r-1/derived/by_group.csv",
            fileType: null,
            ownerKind: "thread",
            runId: null,
            stepId: null,
            threadId: "r-1",
        } as const;
        const { app: routes } = listing({ entries: [table, entry], total: 2, results: 1, extensionCounts: [{ extension: "csv", count: 2 }] });

        const list = await jsonBody(routes.request("/api/v1/analyses/a1/artifacts?role=step_output"));

        expect(list).toMatchObject({
            artifacts: [
                { path: table.path, role: "step_output", ownerKind: "thread", runId: null, stepId: null, threadId: "r-1" },
                { path: entry.path, role: "step_output", ownerKind: "run", runId: "r1", stepId: "s1", threadId: null },
            ],
            total: 2,
        });
    });

    test("an empty `role` is no filter", async () => {
        const { app: routes, reads } = listing();

        const response = await routes.request("/api/v1/analyses/a1/artifacts?role=");

        expect(response.status).toBe(200);
        expect(reads).toEqual([{ analysisId: "a1", query: { sort: "path", limit: 100, offset: 0 } }]);
    });

    test.each(["output", "STEP_OUTPUT", "input,step_output"])("400 `validation_error` for the role value %p, with no read", async (role) => {
        const response = await appWith(UNEXPECTED).request(`/api/v1/analyses/a1/artifacts?role=${role}`);

        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: "validation_error", details: { fieldErrors: { role: anyOf(Array) } } });
    });

    test("503 `unavailable` before the runtime is ready", async () => {
        const response = await appWith(UNEXPECTED, startingBoot).request("/api/v1/analyses/a1/artifacts");

        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({ error: "unavailable", details: { phase: "starting" } });
    });

    test("500 `internal_error` when the read of the analysis for the workspace folder fails", async () => {
        const database = freshDb();
        database.run("ALTER TABLE analyses RENAME TO analyses_unreadable");
        const { app: routes } = listing();

        const response = await routes.request("/api/v1/analyses/ana-1/artifacts");

        expect(response.status).toBe(500);
        expect(await response.json()).toMatchObject({ error: "internal_error" });
    });

    test("scenario: A file with a note, and a file with none: one read gives the notes of the page", async () => {
        const log = { ...entry, path: "runs/r1/s1/output/run.log" };
        const sentence = "Volcano plot of the treated samples against the controls.";
        const reads: { analysisId: string; paths: readonly string[] }[] = [];
        const app = appWith({
            listArtifacts: () => okAsync({ entries: [entry, log], total: 2, results: 1, extensionCounts: [] }),
            readNotes: (_pool, analysisId, paths) => {
                reads.push({ analysisId, paths });
                return okAsync(new Map([[entry.path, { description: sentence, kind: "figure" }]]));
            },
        });

        const list = listBody.parse(await jsonBody(app.request("/api/v1/analyses/a1/artifacts")));

        expect(list.artifacts.map((row) => row["note"])).toEqual([sentence, null]);
        expect(reads).toEqual([{ analysisId: "a1", paths: [entry.path, log.path] }]);
    });

    test("scenario: A note with a short title", async () => {
        const app = appWith({
            listArtifacts: () => okAsync({ entries: [entry], total: 1, results: 1, extensionCounts: [] }),
            readNotes: () => okAsync(new Map([[entry.path, { title: "Volcano plot", description: "Volcano plot of the treated samples.", kind: "figure" }]])),
        });

        const list = listBody.parse(await jsonBody(app.request("/api/v1/analyses/a1/artifacts")));

        expect(list.artifacts.map((row) => row["note"])).toEqual(["Volcano plot"]);
    });

    test("the production routes read the notes with the function of the harness", () => {
        expect(DEFAULT_ARTIFACT_ROUTES_OPTS.readNotes).toBe(queryFileNotes);
    });

    test("scenario: The notes cannot be read", async () => {
        const app = appWith({
            listArtifacts: () => okAsync({ entries: [entry], total: 1, results: 1, extensionCounts: [] }),
            readNotes: () => errAsync({ type: "query_failed", op: "test", cause: "down" }),
        });

        const response = await app.request("/api/v1/analyses/a1/artifacts");

        expect(response.status).toBe(500);
        expect(await response.json()).toMatchObject({ error: "internal_error" });
    });

    test("500 `internal_error` when the ledger read fails", async () => {
        const failed = appWith({ listArtifacts: () => errAsync({ type: "query_failed", op: "test", cause: "down" }) });

        const response = await failed.request("/api/v1/analyses/a1/artifacts");

        expect(response.status).toBe(500);
        expect(await response.json()).toMatchObject({ error: "internal_error" });
    });
});

describe("prunePreviews", () => {
    test("removes each preview older than 24 hours, and keeps a newer one", async () => {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-prune-")));
        created.push(dir);
        const now = Date.UTC(2026, 11, 16);
        for (const [name, ageHours] of [
            ["old", 25],
            ["new", 23],
        ] as const) {
            mkdirSync(join(dir, name));
            writeFileSync(join(dir, name, `${name}.pdf`), "x");
            chmodSync(join(dir, name, `${name}.pdf`), 0o444);
            const at = new Date(now - ageHours * 60 * 60 * 1000);
            utimesSync(join(dir, name), at, at);
        }

        await prunePreviews({ previewsDir: dir, now: () => now });

        expect(readdirSync(dir)).toEqual(["new"]);
    });
});

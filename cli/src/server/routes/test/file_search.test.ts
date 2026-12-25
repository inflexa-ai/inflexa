import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EmbeddingProvider, FileSearchFailure, ReadableFileHit, ReadableFilePage, ReadableFileQuery } from "@inflexa-ai/harness";
import { Hono } from "hono";
import { errAsync, okAsync, ResultAsync } from "neverthrow";
import { z } from "zod";

import { findProjectByRef, getProjectSource } from "../../../db/primary_query.ts";
import { insertAnchor, removeItem } from "../../../db/primary_mutation.ts";
import { asStr256 } from "../../../lib/types.ts";
import { invalidateWorkspaceRoot, workspaceRootForAnalysisId } from "../../../modules/analysis/output.ts";
import { writeMarker } from "../../../modules/anchor/marker.ts";
import { captureLog } from "../../../test_support/log_capture.ts";
import { attachTestSource, freshDb, insertTestAnalysis, itemsOf } from "../../../test_support/db.ts";
import { fakePool, readRuntime } from "../../../test_support/fake_pool.ts";
import { errorBody, jsonBody } from "../../../test_support/response_body.ts";
import { idleBoot } from "../../../test_support/server.ts";
import { DEFAULT_FILE_SEARCH_ROUTE_OPTS, fileSearchRoutes, type FileSearchRouteOpts, type FileSearchRuntime } from "../file_search.ts";

const pageBody = z.object({
    hits: z.array(z.looseObject({ entry: z.string(), path: z.string().nullable() })),
    unread: z.array(z.object({ indexRootId: z.string(), name: z.string(), reason: z.string() })),
    namesOnly: z.array(z.object({ indexRootId: z.string(), name: z.string() })),
    nextCursor: z.string().nullable(),
});

const OUTPUT = "runs/r1/de/output/de.csv";
const WHY = { word: "de", place: "name", text: "de.csv", start: 0, length: 2 } as const;

let base = "";
let sourceId = "";
let workspace = "";

beforeEach(async () => {
    freshDb();
    // The workspace-root memo is process state that outlives freshDb().
    invalidateWorkspaceRoot();
    base = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-file-search-")));
    const home = join(base, "home");
    mkdirSync(home);
    (await writeMarker(home, "A1"))._unsafeUnwrap();
    insertAnchor({ id: "A1", createdAt: 1, updatedAt: 1, cachedPath: home, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
    insertTestAnalysis({ id: "a1", createdAt: 1, updatedAt: 1, name: asStr256("Study"), slug: "study", anchorId: "A1", projectId: "p1" });
    attachTestSource("a1", join(base, "study"), true);
    sourceId = getProjectSource("p1")._unsafeUnwrap()?.source.id ?? "";
    workspace = (await workspaceRootForAnalysisId("a1"))._unsafeUnwrap();
});

afterEach(() => {
    invalidateWorkspaceRoot();
    rmSync(base, { recursive: true, force: true });
});

type Hit = ReadableFileHit["hit"];

/** A hit as the harness gives it: the output of `a1`, with the fields of `over`. */
function hitOf(over: Partial<Hit> = {}): ReadableFileHit {
    const hit: Hit = {
        owner: { kind: "analysis", analysisId: "a1" },
        type: "output",
        entry: OUTPUT,
        title: "Treated against control",
        why: [WHY],
        fileTime: "2026-12-01T00:00:00.000Z",
        score: null,
        origin: { runId: "r1", stepId: "de", stepTitle: "DE", threadId: null },
        words: "The statistics of each gene.",
        descriptionOf: "item",
        kind: "result-table",
        format: "csv",
        sizeBytes: 10,
        version: "v1",
        shape: null,
        facts: null,
        headerPath: null,
        ...over,
    };
    const root =
        hit.owner.kind === "analysis"
            ? ({ kind: "sibling", analysisId: hit.owner.analysisId } as const)
            : ({ kind: "index_root", indexRootId: hit.owner.indexRootId } as const);
    const fromAnalysis = hit.owner.kind === "analysis" ? { analysisId: hit.owner.analysisId, name: "Study" } : undefined;
    return { hit, target: { kind: "ok", root, relative: hit.entry, canonical: `/${hit.entry}`, fromAnalysis }, ownerName: fromAnalysis?.name ?? "Local files" };
}

function localFile(entry: string, over: Partial<Hit> = {}): ReadableFileHit {
    const none = { runId: null, stepId: null, stepTitle: null, threadId: null };
    return hitOf({ owner: { kind: "index_root", indexRootId: sourceId }, type: "project-file", entry, origin: none, ...over });
}

type Asked = { scope: unknown; query: ReadableFileQuery };

type Embed = EmbeddingProvider["embed"];
const VECTOR = [0.1, 0.2];

type SearchApp = { get: (query: string, projectId?: string) => Promise<Response>; asked: Asked[]; embedded: { texts: readonly string[]; scope: unknown }[] };

/** The route over a search that gives `answer` and an embedder, and what the route asked each of them. */
function appOf(
    answer: Partial<ReadableFilePage> | FileSearchFailure = {},
    { embed = () => okAsync([VECTOR]), minSimilarity }: { embed?: Embed; minSimilarity?: number } = {},
): SearchApp {
    const asked: Asked[] = [];
    const embedded: SearchApp["embedded"] = [];
    const embedding: FileSearchRuntime["embedding"] = {
        minSimilarity,
        embed: (texts, session, signal) => {
            embedded.push({ texts, scope: session.scope });
            return embed(texts, session, signal);
        },
    };
    const runtime: FileSearchRuntime = Object.assign(readRuntime(fakePool(() => [])), { embedding });
    const search: FileSearchRouteOpts["search"] = (_deps, session, query) => {
        asked.push({ scope: session.scope, query });
        return "type" in answer ? errAsync(answer) : okAsync({ hits: [], unread: [], namesOnly: [], nextCursor: null, ...answer });
    };
    const routes = fileSearchRoutes(
        { ...idleBoot<FileSearchRuntime>(), runtime: () => runtime },
        { ...DEFAULT_FILE_SEARCH_ROUTE_OPTS, search, embedDeadlineMs: 20 },
    );
    const app = new Hono().route("/projects/:projectId/files", routes);
    return { get: async (query, projectId = "p1") => app.request(`/projects/${projectId}/files/search?${query}`), asked, embedded };
}

describe("GET /projects/:projectId/files/search", () => {
    test("a search by words reads the project and gives the full hit (scenarios: A search by words, An output)", async () => {
        const { get, asked, embedded } = appOf({ hits: [hitOf()], nextCursor: "next" });
        const response = await get("q=%20de%20&by=words");
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
            hits: [
                {
                    owner: { kind: "analysis", analysisId: "a1", name: "Study" },
                    type: "output",
                    entry: OUTPUT,
                    title: "Treated against control",
                    words: "The statistics of each gene.",
                    descriptionOf: "item",
                    why: [WHY],
                    fileTime: "2026-12-01T00:00:00.000Z",
                    kind: "result-table",
                    format: "csv",
                    sizeBytes: 10,
                    facts: null,
                    runId: "r1",
                    stepId: "de",
                    threadId: null,
                    path: join(workspace, OUTPUT),
                },
            ],
            unread: [],
            namesOnly: [],
            nextCursor: "next",
        });
        expect(asked).toEqual([{ scope: { kind: "project", projectId: "p1" }, query: { text: "de", cursor: undefined, limit: 50 } }]);
        expect(embedded).toEqual([]);
    });

    test("a search by meaning gives only the hits that no word found (scenario: A search by meaning)", async () => {
        const near = Array.from({ length: 3 }, (_, i) => hitOf({ entry: `near-${i}.csv`, why: [], score: 0.8 }));
        const { get, asked, embedded } = appOf({ hits: [hitOf(), ...near] }, { minSimilarity: 0.62 });
        const body = pageBody.parse(await jsonBody(await get("q=%20drug%20effect%20&by=meaning&limit=2")));
        expect(body.hits.map(({ entry }) => entry)).toEqual(["near-0.csv", "near-1.csv"]);
        expect(body.nextCursor).toBeNull();
        const scope = { kind: "project", projectId: "p1" };
        expect(embedded).toEqual([{ texts: ["drug effect"], scope }]);
        // The harness gives half of its limit to the matches by words.
        expect(asked).toEqual([{ scope, query: { text: "drug effect", vector: VECTOR, minSimilarity: 0.62, limit: 4 } }]);
    });

    test("the search gets the lowest similarity of the embedder, also 0, null for none, and two times the limit", async () => {
        for (const [minSimilarity, expected] of [
            [undefined, null],
            [0, 0],
        ] as const) {
            const { get, asked } = appOf({}, { minSimilarity });
            await get("q=de&by=meaning");
            expect(asked.map(({ query }) => [query.minSimilarity, query.limit])).toEqual([[expected, 100]]);
        }
    });

    test("the name of a project searches the project with that name", async () => {
        const { get, asked } = appOf({ hits: [hitOf()] });
        const name = findProjectByRef("p1")._unsafeUnwrap()?.name ?? "";
        const body = pageBody.parse(await jsonBody(await get("q=de&by=words", encodeURIComponent(name))));
        expect(body.hits.map(({ path }) => path)).toEqual([join(workspace, OUTPUT)]);
        expect(asked.map(({ scope }) => scope)).toEqual([{ kind: "project", projectId: "p1" }]);
    });

    test("the cursor goes to the search, and a limit outside 1 to 50 gives the nearest one (scenario: The next page)", async () => {
        const { get, asked } = appOf();
        for (const limit of ["0", "-3", "7", "50", "51", "x", "2.5", "", "0x10", "1e1"]) await get(`q=de&by=words&cursor=c1&limit=${limit}`);
        expect(asked.map(({ query }) => query.limit)).toEqual([1, 1, 7, 50, 50, 50, 50, 50, 50, 50]);
        expect(asked[0]?.query.cursor).toBe("c1");
    });

    test("an index root that the search did not have is in the answer with no hit (scenario: An index root that was not indexed)", async () => {
        const unread = [{ indexRootId: "s1", name: "Local files", reason: "not_indexed" }] as const;
        expect(pageBody.parse(await jsonBody(await appOf({ unread }).get("q=de&by=words")))).toEqual({
            hits: [],
            unread: [...unread],
            namesOnly: [],
            nextCursor: null,
        });
    });

    test("an index root that the search read by name only is in the answer (scenario: An index root that was read by name only)", async () => {
        const namesOnly = [{ indexRootId: "s1", name: "Clinic" }];
        expect(pageBody.parse(await jsonBody(await appOf({ namesOnly }).get("q=de&by=words"))).namesOnly).toEqual(namesOnly);
    });

    test("a file of the Local files gives the file of the person (scenario: A file in a folder of the Local files)", async () => {
        const body = pageBody.parse(await jsonBody(await appOf({ hits: [localFile("study/raw/counts.csv"), localFile("study/a.csv")] }).get("q=de&by=words")));
        expect(body.hits.map(({ path }) => path)).toEqual([join(base, "study", "raw", "counts.csv"), join(base, "study", "a.csv")]);
        expect(body.hits[0]?.owner).toEqual({ kind: "indexRoot", indexRootId: sourceId, name: "Local files" });
    });

    test("an item that left the project keeps its hit, with no path (scenario: An item that left the project)", async () => {
        const [item] = itemsOf("p1");
        removeItem("p1", item?.id ?? "", 2)._unsafeUnwrap();
        const body = pageBody.parse(await jsonBody(await appOf({ hits: [localFile("study/raw/counts.csv"), hitOf()] }).get("q=de&by=words")));
        expect(body.hits.map(({ path }) => path)).toEqual([null, join(workspace, OUTPUT)]);
    });

    test("the path comes from the decided path of the hit", async () => {
        const decided = (hit: ReadableFileHit, relative: string): ReadableFileHit => ({ ...hit, target: { ...hit.target, relative } });
        const hits = [decided(hitOf(), "runs/r1/x.csv"), decided(localFile("study/a.csv"), "study/b.csv")];
        const body = pageBody.parse(await jsonBody(await appOf({ hits }).get("q=de&by=words")));
        expect(body.hits.map(({ path }) => path)).toEqual([join(workspace, "runs", "r1", "x.csv"), join(base, "study", "b.csv")]);
    });

    test("a file item and a dot name of the Local files: the file, and no path", async () => {
        attachTestSource("a1", join(base, "notes.csv"), false);
        const notes = itemsOf("p1").find(({ isDir }) => !isDir)?.entry ?? "";
        const body = pageBody.parse(await jsonBody(await appOf({ hits: [localFile(notes), localFile("study/.env")] }).get("q=de&by=words")));
        expect(body.hits.map(({ path }) => path)).toEqual([join(base, "notes.csv"), null]);
    });

    test("the search reads no disk: a folder of an analysis that is gone keeps its path, and an unknown analysis has none", async () => {
        rmSync(join(base, "home"), { recursive: true });
        invalidateWorkspaceRoot();
        const unknown = hitOf({ owner: { kind: "analysis", analysisId: "gone" } });
        const body = pageBody.parse(await jsonBody(await appOf({ hits: [hitOf(), unknown] }).get("q=de&by=words")));
        expect(body.hits.map(({ path }) => path)).toEqual([join(workspace, OUTPUT), null]);
    });

    test("a group and a dimension have their facts and no path (scenario: A group)", async () => {
        const group = { kind: "group", name: "reads", pattern: "study/*.fastq", files: 3 } as const;
        const dimension = { kind: "dimension", name: "treatment" } as const;
        const hits = [
            localFile("study", { type: "project-file-group", facts: group, fileTime: null }),
            localFile("treatment", { type: "dimension", facts: { ...dimension, seenIn: [] }, fileTime: null }),
        ];
        const body = pageBody.parse(await jsonBody(await appOf({ hits }).get("q=de&by=words")));
        expect(body.hits.map(({ path, facts }) => ({ path, facts }))).toEqual([
            { path: null, facts: group },
            { path: null, facts: dimension },
        ]);
    });
});

describe("the errors of the search of a project", () => {
    test("a text, a `by`, or a cursor that is not correct answers 400 and names the field (scenario: A text that is not correct)", async () => {
        const { get, asked, embedded } = appOf();
        const cases = [
            ["by=words", "q"],
            ["q=%20&by=words", "q"],
            [`q=${"a".repeat(501)}&by=words`, "q"],
            ["q=de", "by"],
            ["q=de&by=date", "by"],
            ["q=de&by=meaning&cursor=c1", "cursor"],
        ] as const;
        for (const [query, field] of cases) {
            const response = await get(query);
            expect({ query, status: response.status, body: await errorBody(response) }).toMatchObject({
                query,
                status: 400,
                body: { error: "validation_error", details: { fieldErrors: { [field]: [expect.any(String)] } } },
            });
        }
        expect([asked, embedded]).toEqual([[], []]);
        expect((await get(`q=${"a".repeat(500)}&by=words`)).status).toBe(200);
    });

    test("more than 16 words answer 400 before an embedding and a search, and a bad cursor of the harness answers 400", async () => {
        const many = Array.from({ length: 17 }, (_, i) => `w${i}`).join("+");
        for (const by of ["words", "meaning"]) {
            const { get, asked, embedded } = appOf({}, { embed: () => errAsync({ type: "auth", retryable: false, message: "down" }) });
            const response = await get(`q=${many}&by=${by}`);
            expect({ by, status: response.status, body: await errorBody(response) }).toMatchObject({
                by,
                status: 400,
                body: { error: "validation_error", details: { fieldErrors: { q: ["must have at most 16 words"] } } },
            });
            expect([asked, embedded]).toEqual([[], []]);
        }
        const cursor = await appOf({ type: "invalid_cursor" }).get("q=de&by=words&cursor=x");
        expect({ status: cursor.status, body: await errorBody(cursor) }).toMatchObject({
            status: 400,
            body: { details: { fieldErrors: { cursor: ["is not valid"] } } },
        });
    });

    test("a text with no embedding answers 503 and searches nothing, and the words still work (scenario: The embedding fails)", async () => {
        const failures: [string, Embed][] = [
            ["error", () => errAsync({ type: "auth", retryable: false, message: "secret", cause: null })],
            ["no vector", () => okAsync([])],
            ["empty vector", () => okAsync([[]])],
            ["no answer", () => new ResultAsync(new Promise(() => {}))],
        ];
        for (const [name, embed] of failures) {
            const { get, asked } = appOf({ hits: [hitOf()] }, { embed });
            const response = await get("q=de&by=meaning");
            const body = await errorBody(response);
            expect([name, response.status, body.error, JSON.stringify(body).includes("secret")]).toEqual([name, 503, "embedding_unavailable", false]);
            expect(asked).toEqual([]);
            expect(pageBody.parse(await jsonBody(await get("q=de&by=words"))).hits).toHaveLength(1);
        }
    });

    test("the end of the wait ends the request of the embedding, and an answer in time does not (scenario: The embedding is too slow)", async () => {
        const signals: (AbortSignal | undefined)[] = [];
        const never: Embed = (_texts, _session, signal) => {
            signals.push(signal);
            return new ResultAsync(new Promise(() => {}));
        };
        const inTime: Embed = (_texts, _session, signal) => {
            signals.push(signal);
            return okAsync([VECTOR]);
        };
        expect((await appOf({}, { embed: never }).get("q=de&by=meaning")).status).toBe(503);
        expect((await appOf({}, { embed: inTime }).get("q=de&by=meaning")).status).toBe(200);
        expect(signals.map((signal) => signal?.aborted)).toEqual([true, false]);
    });

    test("the log names the class of a failed embedding, and no text of the provider", async () => {
        const log = captureLog();
        const failed: Embed = () => errAsync({ type: "auth", retryable: false, message: "raw text", cause: new Error("raw cause") });
        await appOf({}, { embed: failed }).get("q=de&by=meaning");
        await log.stop();
        const line = log.lines.find((text) => text.includes("has no embedding")) ?? "";
        expect(line).toContain('"reason":"the model endpoint refused the credential"');
        expect(line).not.toContain("raw");
    });

    test("an unknown project answers 404 (scenario: An unknown project)", async () => {
        const { get, asked } = appOf();
        const response = await get("q=de&by=words", "nope");
        expect({ status: response.status, error: (await errorBody(response)).error }).toEqual({ status: 404, error: "not_found" });
        expect(asked).toEqual([]);
    });

    test("a failed read and a project with too many analyses answer 500", async () => {
        const failures: FileSearchFailure[] = [
            { type: "query_failed", op: "x", cause: new Error("down") },
            { type: "too_many_analyses", limit: 2000, message: "too many" },
        ];
        for (const failure of failures) expect((await appOf(failure).get("q=de&by=words")).status).toBe(500);
    });

    test("a runtime that is not ready answers 503", async () => {
        const response = await new Hono()
            .route("/projects/:projectId/files", fileSearchRoutes(idleBoot<FileSearchRuntime>()))
            .request("/projects/p1/files/search?q=de&by=words");
        expect({ status: response.status, error: (await errorBody(response)).error }).toEqual({ status: 503, error: "unavailable" });
    });
});

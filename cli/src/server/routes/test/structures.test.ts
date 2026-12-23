import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { captureLog } from "../../../test_support/log_capture.ts";
import { idleAppDeps } from "../../../test_support/server.ts";
import { buildApp } from "../../app.ts";
import { DEFAULT_STRUCTURE_ROUTE_OPTS, MODEL_MAX_BYTES, MODEL_READ_WIDTH, MODEL_WAIT_LIMIT, structureRoutes, type StructureRouteOpts } from "../structures.ts";

const TOKEN = "a".repeat(64);
const PDB = "AF-P38398-F1-model_v6.pdb";
const HOST = "https://alphafold.ebi.ac.uk";

/** What the stand-in for AlphaFold DB answers, a real HTTP server, thus the redirects, the compression, and the closes are real. */
let answer: (request: Request) => Response | Promise<Response>;
let seen: { url: string; headers: Headers }[] = [];
let upstream: ReturnType<typeof Bun.serve>;

beforeAll(() => {
    upstream = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: (request) => answer(request) });
});
afterAll(() => upstream.stop(true));
beforeEach(() => {
    seen = [];
    answer = () => new Response("ATOM      1");
});

function routes(change: Partial<StructureRouteOpts> = {}): ReturnType<typeof structureRoutes> {
    return structureRoutes({
        ...DEFAULT_STRUCTURE_ROUTE_OPTS,
        fetch: (url, init) => {
            seen.push({ url, headers: new Headers(init.headers) });
            return fetch(url.replace(HOST, upstream.url.origin), init);
        },
        ...change,
    });
}

async function expectError(response: Response, status: number, error: string): Promise<void> {
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error });
}

describe("GET /api/v1/structures/alphafold/:name", () => {
    test("gives the text of the model with the type of its format, and sends one request with nothing of the client (scenario: A model)", async () => {
        for (const [name, type] of [
            [PDB, "text/x-pdb; charset=utf-8"],
            ["AF-P38398-2-F1-model_v6.cif", "text/x-mmcif; charset=utf-8"],
        ] as const) {
            seen = [];
            const response = await routes().request(`/alphafold/${name}`, { headers: { Cookie: "inflexa_session=s", Authorization: "Bearer t" } });
            expect(response.status).toBe(200);
            expect(await response.text()).toBe("ATOM      1");
            expect(response.headers.get("Content-Type")).toBe(type);
            expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
            expect(response.headers.get("Cache-Control")).toBe("no-store");
            expect(seen.map(({ url }) => url)).toEqual([`${HOST}/files/${name}`]);
            expect([...(seen[0]?.headers.keys() ?? [])]).toEqual([]);
        }
    });

    test("refuses each other name with 400 and sends no request (scenario: A name that is no model file)", async () => {
        const names = [
            "https://example.com/AF-P38398-F1-model_v6.pdb",
            "../api/prediction/P38398",
            `x/../${PDB}`,
            `@example.com/${PDB}`,
            `${PDB}?download=1`,
            `${PDB}#a`,
            "AF-P38398-F1-model_v6.bcif",
            "AF-P38398-F1-predicted_aligned_error_v6.png",
            "AF-P38398-F1-model_v0.pdb",
            `AF-${"A".repeat(65 - "AF--F1-model_v6.pdb".length)}-F1-model_v6.pdb`,
        ];
        for (const name of names) await expectError(await routes().request(`/alphafold/${encodeURIComponent(name)}`), 400, "validation_error");
        expect(seen).toEqual([]);
        const longest = `AF-${"A".repeat(64 - "AF--F1-model_v6.pdb".length)}-F1-model_v6.pdb`;
        expect((await routes().request(`/alphafold/${longest}`)).status).toBe(200);
    });

    test("gives 404 for a version that is gone (scenario: A version that AlphaFold DB does not have)", async () => {
        answer = () => new Response("gone", { status: 404 });
        await expectError(await routes().request(`/alphafold/${PDB}`), 404, "not_found");
    });

    test("gives a model of exactly the limit, and 413 for one byte more, counted after the decompression (scenario: A model that is too large)", async () => {
        const compressed = (bytes: number) => new Response(Bun.gzipSync(Buffer.alloc(bytes, "A")), { headers: { "Content-Encoding": "gzip" } });
        answer = () => compressed(MODEL_MAX_BYTES);
        const whole = await routes().request(`/alphafold/${PDB}`);
        expect(whole.status).toBe(200);
        expect((await whole.arrayBuffer()).byteLength).toBe(MODEL_MAX_BYTES);
        answer = () => compressed(MODEL_MAX_BYTES + 1);
        await expectError(await routes().request(`/alphafold/${PDB}`), 413, "body_too_large");
    });

    test("gives 503 for a refusal, a redirect, a connection that breaks in the body, and no connection (scenario: AlphaFold DB does not give the model)", async () => {
        const failures: (typeof answer)[] = [
            () => new Response("no", { status: 403 }),
            () => new Response("no", { status: 500 }),
            () => new Response(null, { status: 204 }),
            () => new Response("ATOM", { status: 206 }),
            () => Response.redirect(`${upstream.url.origin}/files/other.pdb`, 302),
            () => new Response(new ReadableStream({ start: (controller) => (controller.enqueue(Buffer.from("ATOM")), controller.error(new Error("broken"))) })),
        ];
        for (const failure of failures) {
            answer = failure;
            await expectError(await routes().request(`/alphafold/${PDB}`), 503, "unavailable");
        }
        await expectError(await routes({ fetch: () => Promise.reject(new TypeError("no network")) }).request(`/alphafold/${PDB}`), 503, "unavailable");
    });

    test("gives 503 when the time is over, before the headers and in the body (scenario: AlphaFold DB does not give the model)", async () => {
        const waits: (typeof answer)[] = [
            () => new Promise<Response>(() => undefined),
            () => new Response(new ReadableStream({ start: (controller) => controller.enqueue(Buffer.from("ATOM")) })),
        ];
        for (const wait of waits) {
            answer = wait;
            await expectError(await routes({ timeoutMs: 100 }).request(`/alphafold/${PDB}`), 503, "unavailable");
        }
    });

    test("cancels an endless model at the limit (scenario: A model that is too large)", async () => {
        const canceled = Promise.withResolvers<undefined>();
        const chunk = Buffer.alloc(1024 * 1024, "A");
        const endless = new ReadableStream<Uint8Array>({ pull: (controller) => controller.enqueue(chunk), cancel: () => canceled.resolve(undefined) });
        await expectError(await routes({ fetch: () => Promise.resolve(new Response(endless)) }).request(`/alphafold/${PDB}`), 413, "body_too_large");
        await canceled.promise;
    });

    test("ends the request to AlphaFold DB when the client closes, before the headers and in the body", async () => {
        const waits: (typeof answer)[] = [
            () => new Promise<Response>(() => undefined),
            () => new Response(new ReadableStream({ start: (controller) => controller.enqueue(Buffer.from("ATOM")) })),
        ];
        for (const wait of waits) {
            const reached = Promise.withResolvers<undefined>();
            const ended = Promise.withResolvers<undefined>();
            answer = (request) => {
                request.signal.addEventListener("abort", () => ended.resolve(undefined));
                reached.resolve(undefined);
                return wait(request);
            };
            const client = new AbortController();
            const pending = routes().request(new Request(`http://localhost/alphafold/${PDB}`, { signal: client.signal }));
            await reached.promise;
            client.abort();
            await ended.promise;
            await expectError(await pending, 503, "unavailable");
        }
    });

    test("reads a fixed number of models at one time, and a request that waits gets its model or ends with its client (scenario: Many models at one time)", async () => {
        const full = Promise.withResolvers<undefined>();
        const open = Promise.withResolvers<undefined>();
        let running = 0;
        let most = 0;
        answer = async () => {
            most = Math.max(most, ++running);
            if (running === MODEL_READ_WIDTH) full.resolve(undefined);
            await open.promise;
            running -= 1;
            return new Response("ATOM");
        };
        const app = routes();
        const all = Array.from({ length: 3 * MODEL_READ_WIDTH }, () => app.request(`/alphafold/${PDB}`));
        await full.promise;
        open.resolve(undefined);
        expect((await Promise.all(all)).map(({ status }) => status)).toEqual(all.map(() => 200));
        expect(most).toBe(MODEL_READ_WIDTH);

        seen = [];
        answer = () => new Promise<Response>(() => undefined);
        const held = new AbortController();
        const closing = new AbortController();
        const ask = (signal: AbortSignal) => app.request(new Request(`http://localhost/alphafold/${PDB}`, { signal }));
        const holders = Array.from({ length: MODEL_READ_WIDTH }, () => ask(held.signal));
        const waiting = ask(closing.signal);
        closing.abort();
        await expectError(await waiting, 503, "unavailable");
        expect(seen).toHaveLength(MODEL_READ_WIDTH);
        held.abort();
        for (const holder of holders) await expectError(await holder, 503, "unavailable");
    });

    test("refuses a request past the limit of the requests that wait, sends nothing for it, and serves each request that waited (scenario: Too many requests wait)", async () => {
        const open = Promise.withResolvers<undefined>();
        answer = async () => {
            await open.promise;
            return new Response("ATOM");
        };
        const app = routes();
        const held = Array.from({ length: MODEL_READ_WIDTH + MODEL_WAIT_LIMIT }, () => app.request(`/alphafold/${PDB}`));
        const refused = await app.request(`/alphafold/${PDB}`);
        expect(refused.status).toBe(503);
        expect(await refused.json()).toMatchObject({ error: "unavailable", message: "Too many models load at this time. Try again later." });
        expect(seen).toHaveLength(MODEL_READ_WIDTH);
        open.resolve(undefined);
        expect((await Promise.all(held)).map(({ status }) => status)).toEqual(held.map(() => 200));
        expect(seen).toHaveLength(MODEL_READ_WIDTH + MODEL_WAIT_LIMIT);
    });

    test("logs the cause of a failure, and logs nothing when the client closes", async () => {
        const failing = routes({
            fetch: () => {
                throw new Error("the socket is gone");
            },
        });
        const log = captureLog();
        await expectError(await failing.request(`/alphafold/${PDB}`), 503, "unavailable");
        await expectError(await failing.request(new Request(`http://localhost/alphafold/${PDB}`, { signal: AbortSignal.abort() })), 503, "unavailable");
        await log.stop();
        const lines = log.lines.filter((line) => line.includes("a model of AlphaFold DB"));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain("the socket is gone");
    });

    test("the app serves the route behind the credential", async () => {
        const app = buildApp(idleAppDeps(TOKEN));
        await expectError(await app.request("/api/v1/structures/alphafold/x"), 401, "unauthorized");
        await expectError(await app.request("/api/v1/structures/alphafold/x", { headers: { Authorization: `Bearer ${TOKEN}` } }), 400, "validation_error");
    });
});

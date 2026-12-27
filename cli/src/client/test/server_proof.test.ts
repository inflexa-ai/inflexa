import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";

import type { ServerDiscovery } from "../../api/server.ts";
import { processIdentity } from "../../lib/lock.ts";
import { present } from "../../lib/present.ts";
import { freshDb } from "../../test_support/db.ts";
import { startTestServer, type TestServer } from "../../test_support/server.ts";
import { readServerDiscovery, request, type ClientOpts } from "../api.ts";
import { gui } from "../commands/gui.ts";
import { DEFAULT_SERVER_LOOKUP_OPTS, describeServerError, lookupServer, serverClient, signalServer, type ServerLookupOpts } from "../server.ts";

// Real listeners on 127.0.0.1, because the subject is what leaves this process for a port that a different program holds.

type Seen = { readonly path: string; readonly authorization: string | null; readonly body: string };
type Stranger = { readonly port: number; readonly seen: Seen[] };

let server: TestServer;
let discovery: ServerDiscovery;
const cleanups: (() => Promise<unknown>)[] = [];

beforeEach(() => {
    freshDb();
    server = startTestServer();
    discovery = present(readServerDiscovery(server.discoveryPath)._unsafeUnwrap(), "the discovery record of the test server");
});

afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
    await server.stop();
});

/** A program that is not the server: it answers each request with a good server state, or with what `proof` gives for the proof route. */
function stranger(proof: (nonce: string) => Response | Promise<Response> = () => stateAnswer(), port = 0): Stranger {
    const seen: Seen[] = [];
    const listener = Bun.serve({
        hostname: "127.0.0.1",
        port,
        fetch: async (req) => {
            const url = new URL(req.url);
            seen.push({ path: url.pathname, authorization: req.headers.get("Authorization"), body: await req.text() });
            return url.pathname === "/api/v1/server/proof" ? await proof(url.searchParams.get("nonce") ?? "") : stateAnswer();
        },
    });
    cleanups.push(() => listener.stop(true));
    return { port: present(listener.port, "the port of a TCP listener"), seen };
}

function stateAnswer(): Response {
    return Response.json({
        version: discovery.version,
        apiVersion: discovery.apiVersion,
        startedAt: discovery.startedAt,
        phase: "ready",
        nonce: "0".repeat(64),
    });
}

/** The production lookup over a discovery file that `over` changes. */
function lookupOf(over: Partial<ServerDiscovery>): ServerLookupOpts {
    writeFileSync(server.discoveryPath, JSON.stringify({ ...discovery, ...over }));
    return { ...DEFAULT_SERVER_LOOKUP_OPTS, discoveryPath: server.discoveryPath };
}

/** A live process that is not a server, as the pid of a file with no start token can name. */
function otherProcess(): number {
    const child = Bun.spawn(["sleep", "60"]);
    cleanups.push(() => {
        child.kill();
        return child.exited;
    });
    return child.pid;
}

/** What a listener must never get: the token, or the body of a request. */
function secretsIn({ seen }: Stranger): Seen[] {
    return seen.filter(({ authorization, body }) => authorization !== null || body !== "");
}

describe("lookupServer: a different program holds the port", () => {
    test("with a dead pid, the file is stale, and the listener gets no request", async () => {
        const child = Bun.spawn(["true"]);
        await child.exited;
        const other = stranger();
        const found = await lookupServer(lookupOf({ pid: child.pid, port: other.port }));
        expect(found._unsafeUnwrap().kind).toBe("stale");
        expect(other.seen).toEqual([]);
    });

    test("with a live pid of a different process, the listener does not count as the server, and gets no token", async () => {
        const other = stranger();
        const found = await lookupServer(lookupOf({ pid: otherProcess(), processStart: null, port: other.port }));
        const e = found._unsafeUnwrapErr();
        expect(e.type).toBe("unproven");
        expect(describeServerError(e)).toContain("start it again");
        expect(secretsIn(other)).toEqual([]);
    });

    test("an old proof of the real server does not pass", async () => {
        const old = await (await fetch(`${server.baseUrl}/api/v1/server/proof?nonce=${"ab".repeat(32)}`)).text();
        const other = stranger(() => new Response(old));
        const found = await lookupServer(lookupOf({ port: other.port }));
        expect(found._unsafeUnwrapErr().type).toBe("unproven");
        expect(secretsIn(other)).toEqual([]);
    });

    test("a proof that a listener gets from the real server on its port does not pass", async () => {
        const other = stranger((nonce) => fetch(`${server.baseUrl}/api/v1/server/proof?nonce=${nonce}`));
        const found = await lookupServer(lookupOf({ port: other.port }));
        expect(found._unsafeUnwrapErr().type).toBe("unproven");
        expect(secretsIn(other)).toEqual([]);
    });

    test("a server that cannot prove itself, as one of an older version, gives the instruction and gets no token", async () => {
        const older = stranger(() => Response.json({ error: "unauthorized", message: "Send the token." }, { status: 401 }));
        const e = (await lookupServer(lookupOf({ port: older.port })))._unsafeUnwrapErr();
        expect(e.type).toBe("unproven");
        expect(describeServerError(e)).toContain("inflexa server stop");
        expect(secretsIn(older)).toEqual([]);
    });

    test("a proxy of the environment gets nothing: the proof and the token go to 127.0.0.1 with no proxy", async () => {
        const proxy = stranger((nonce) => fetch(`${server.baseUrl}/api/v1/server/proof?nonce=${nonce}`));
        /* oxlint-disable no-restricted-properties -- the subject is how fetch reads the proxy variables of the process */
        // Assigned and never deleted: after a delete, Bun does not read a later value of these variables.
        const names = ["HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy"] as const;
        const saved = names.map((name) => process.env[name] ?? "");
        for (const name of names) process.env[name] = name.toLowerCase() === "http_proxy" ? `http://127.0.0.1:${proxy.port}` : "corp.example.com";
        try {
            expect((await lookupServer(lookupOf({})))._unsafeUnwrap().kind).toBe("answering");
            expect(proxy.seen).toEqual([]);
        } finally {
            for (const [i, name] of names.entries()) process.env[name] = saved[i] ?? "";
        }
        /* oxlint-enable no-restricted-properties */
    });

    test("the real server proves itself", async () => {
        expect((await lookupServer(lookupOf({ processStart: processIdentity(process.pid).start })))._unsafeUnwrap().kind).toBe("answering");
    });
});

describe("the stop signal", () => {
    test("it goes only to the process that wrote the file", async () => {
        const child = Bun.spawn(["sleep", "60"]);
        cleanups.push(() => {
            child.kill("SIGKILL");
            return child.exited;
        });
        const own = processIdentity(child.pid);
        const file: ServerDiscovery = { ...discovery, pid: own.pid, machine: own.machine, host: own.host, processStart: own.start };
        for (const other of [{ processStart: null }, { processStart: "a different start" }, { machine: "0".repeat(32) }])
            expect(signalServer({ ...file, ...other })).toBe(false);
        expect(child.killed).toBe(false);
        expect(signalServer(file)).toBe(true);
        await child.exited;
        expect(child.signalCode).toBe("SIGTERM");
    });
});

describe("a request after the lookup", () => {
    /** The client of the discovery file, with the server gone and `other` on its port. */
    async function replaced(): Promise<{ client: ClientOpts; other: Stranger }> {
        const client = serverClient(discovery, (url, init) => fetch(url, init), 2_000);
        expect((await request("GET", "/api/v1/server", {}, client)).isOk()).toBe(true);
        await server.stop();
        return { client, other: stranger(undefined, server.port) };
    }

    test("a program that takes the port of a server that ended gets no token and no chat", async () => {
        const { client, other } = await replaced();
        const sent = await request("POST", "/api/v1/analyses/a/threads/t/chat", { body: { message: "a private question" } }, client);
        expect(sent._unsafeUnwrapErr().type).toBe("unproven");
        expect(secretsIn(other)).toEqual([]);
    });

    test("`inflexa gui` opens no page and prints no link", async () => {
        const { client, other } = await replaced();
        const shown: string[] = [];
        const exit = spyOn(process, "exit").mockImplementation(() => {
            throw new Error("exit");
        });
        const said = spyOn(console, "error").mockImplementation(() => undefined);
        try {
            const run = gui({
                ...client,
                write: (line) => void shown.push(line),
                open: (link) => {
                    shown.push(link);
                    throw new Error("no page opens");
                },
            });
            await expect(run).rejects.toThrow("exit");
        } finally {
            exit.mockRestore();
            said.mockRestore();
        }
        expect(shown).toEqual([]);
        expect(secretsIn(other)).toEqual([]);
    });
});

describe("GET /api/v1/server/proof", () => {
    const proofOf = async (query: string): Promise<{ status: number; text: string }> => {
        const response = await fetch(`${server.baseUrl}/api/v1/server/proof${query}`);
        return { status: response.status, text: await response.text() };
    };

    test("it needs no credential, a new nonce gives a new proof, and no answer holds the token", async () => {
        const [first, second] = await Promise.all([proofOf(`?nonce=${"ab".repeat(32)}`), proofOf(`?nonce=${"cd".repeat(32)}`)]);
        expect([first.status, second.status]).toEqual([200, 200]);
        expect(first.text).not.toBe(second.text);
        expect(first.text + second.text).not.toContain(server.token);
    });

    test("400 for a nonce that is not 64 hex characters", async () => {
        for (const query of ["", "?nonce=", "?nonce=ab", `?nonce=${"zz".repeat(32)}`, `?nonce=${"ab".repeat(33)}`]) {
            expect((await proofOf(query)).status).toBe(400);
        }
    });
});

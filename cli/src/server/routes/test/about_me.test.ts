import { describe, expect, test } from "bun:test";
import type { AboutMeView, InvalidCursor, MemoryPort, MemoryPortError, MemoryReadViewInput, UserPreference } from "@inflexa-ai/harness";
import { Hono } from "hono";
import { errAsync, okAsync, type ResultAsync } from "neverthrow";
import { z } from "zod";

import { errorBody, jsonBody } from "../../../test_support/response_body.ts";
import { idleAppDeps, idleBoot } from "../../../test_support/server.ts";
import { buildApp } from "../../app.ts";
import { aboutMeRoutes } from "../about_me.ts";

const PREFERENCE: UserPreference = {
    id: "pref_1",
    seq: 7,
    orgId: "local",
    userId: "local",
    text: "Use the color-blind safe palette.",
    source: "stated",
    author: { kind: "agent", id: "analyst", chatId: "secret-chat" },
    at: "2026-12-20T09:00:00.000Z",
    active: true,
};

type Answer = Pick<AboutMeView, "preferences" | "nextCursor"> | MemoryPortError | InvalidCursor;

/** The route over a memory that gives `answerOf` the cursor, and what the route asked it. */
function appOf(answerOf: (cursor: string | undefined) => Answer) {
    const asked: MemoryReadViewInput[] = [];
    function readView(input: MemoryReadViewInput): ResultAsync<AboutMeView, MemoryPortError | InvalidCursor> {
        asked.push(input);
        const answer = answerOf(input.view === "about-me" ? input.cursor : undefined);
        return "type" in answer ? errAsync(answer) : okAsync({ view: "about-me", orgId: "local", userId: "local", ...answer });
    }
    // SAFETY: each overload of the port ties the view of the answer to the view of the input, and the route asks for one view only.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- one function cannot state the overloads (see SAFETY)
    const runtime = { memory: { readView: readView as MemoryPort["readView"] } };
    const app = new Hono().route("/about-me", aboutMeRoutes({ ...idleBoot<typeof runtime>(), runtime: () => runtime }));
    return { get: async (query = ""): Promise<Response> => app.request(`/about-me${query}`), asked };
}

describe("GET /about-me", () => {
    test("gives the four fields of each preference of the local person, and not the chat (scenario: A person with preferences)", async () => {
        const observed = { ...PREFERENCE, id: "pref_2", source: "observed" } as const;
        const { get, asked } = appOf(() => ({ preferences: [PREFERENCE, observed], nextCursor: "next" }));
        expect(await jsonBody(get())).toEqual({
            preferences: [
                { id: "pref_1", text: PREFERENCE.text, source: "stated", at: PREFERENCE.at },
                { id: "pref_2", text: PREFERENCE.text, source: "observed", at: PREFERENCE.at },
            ],
            nextCursor: "next",
        });
        const person = { userId: "local", orgId: "local" };
        expect(asked).toEqual([{ view: "about-me", scope: { kind: "user", ...person }, viewer: person, limit: 50, cursor: undefined }]);
    });

    test("nothing learned gives an empty list (scenario: Nothing learned)", async () => {
        expect(await jsonBody(appOf(() => ({ preferences: [], nextCursor: null })).get())).toEqual({ preferences: [], nextCursor: null });
    });

    test("the cursor of a page gives the preferences after it (scenario: The next page)", async () => {
        const older = { ...PREFERENCE, id: "pref_0" };
        const { get } = appOf((cursor) =>
            cursor === "after pref_1" ? { preferences: [older], nextCursor: null } : { preferences: [PREFERENCE], nextCursor: "after pref_1" },
        );
        const page = z.object({ preferences: z.array(z.object({ id: z.string() })), nextCursor: z.string().nullable() });
        const first = page.parse(await jsonBody(get("?limit=1")));
        const second = page.parse(await jsonBody(get(`?limit=1&cursor=${encodeURIComponent(first.nextCursor ?? "")}`)));
        expect([first, second]).toEqual([
            { preferences: [{ id: "pref_1" }], nextCursor: "after pref_1" },
            { preferences: [{ id: "pref_0" }], nextCursor: null },
        ]);
    });

    test("a limit above 200 gives 200, and a limit that is no positive integer gives 50", async () => {
        const { get, asked } = appOf(() => ({ preferences: [], nextCursor: null }));
        for (const limit of ["1", "200", "201", "0", "-1", "x", "2.5", ""]) await get(`?cursor=c1&limit=${limit}`);
        expect(asked.map((input) => (input.view === "about-me" ? [input.limit, input.cursor] : null))).toEqual(
            [1, 200, 200, 50, 50, 50, 50, 50].map((limit) => [limit, "c1"]),
        );
    });

    test("a bad cursor answers 400 (scenario: A bad cursor)", async () => {
        const response = await appOf(() => ({ type: "invalid_cursor" })).get("?cursor=bad");
        expect({ status: response.status, body: await errorBody(response) }).toMatchObject({
            status: 400,
            body: { error: "validation_error", details: { fieldErrors: { cursor: ["is not valid"] } } },
        });
    });

    test("a failed read answers 500 with no cause", async () => {
        const response = await appOf(() => ({ type: "query_failed", op: "memory", cause: new Error("secret") })).get();
        const body = await errorBody(response);
        expect([response.status, body.error, JSON.stringify(body).includes("secret")]).toEqual([500, "internal_error", false]);
    });

    test("the app has the route behind the credential, and it waits for the runtime (scenario: The runtime is not ready)", async () => {
        const token = "a".repeat(64);
        const app = buildApp(idleAppDeps(token));
        expect((await app.request("/api/v1/about-me")).status).toBe(401);
        const response = await app.request("/api/v1/about-me", { headers: { Authorization: `Bearer ${token}` } });
        expect([response.status, (await errorBody(response)).error]).toEqual([503, "unavailable"]);
    });
});

import { describe, expect, test } from "bun:test";
import { ok } from "neverthrow";
import { z } from "zod";

import type { ClientOpts } from "../api.ts";
import { fetchChatContext, rerunDataProfile } from "../runs.ts";

const BASE = "http://127.0.0.1:8436";
const A = `${BASE}/api/v1/analyses/a1`;

/** One request that the client sent: its method, its URL, and its body. */
type Sent = { method: string; url: string; body: unknown };

/** Client opts whose fetch gives `respond()` and records each request. */
function recording(respond: () => Response): { opts: ClientOpts; sent: Sent[] } {
    const sent: Sent[] = [];
    return {
        opts: {
            discover: () => ok({ baseUrl: BASE, token: "tok" }),
            fetch: (url, init) => {
                sent.push({
                    method: init.method ?? "GET",
                    url,
                    body: typeof init.body === "string" ? JSON.parseResult(init.body, z.object({ threadId: z.string() }))._unsafeUnwrap() : init.body,
                });
                return Promise.resolve(respond());
            },
        },
        sent,
    };
}

describe("the profile calls name the thread of the chat", () => {
    test("fetchChatContext sends the thread in the query, and no query with no thread", async () => {
        const { opts, sent } = recording(() =>
            Response.json({
                analysisId: "a1",
                agentId: "conversation-agent",
                dataProfile: { status: null },
                parity: { kind: "no_inputs", materialized: false },
            }),
        );
        (await fetchChatContext("a1", "thread 1", opts))._unsafeUnwrap();
        (await fetchChatContext("a1", undefined, opts))._unsafeUnwrap();
        expect(sent.map((s) => [s.method, s.url])).toEqual([
            ["GET", `${A}/chat-context?threadId=thread+1`],
            ["GET", `${A}/chat-context`],
        ]);
    });

    test("rerunDataProfile sends the thread in the body, and no body with no thread", async () => {
        const { opts, sent } = recording(() => Response.json({ outcome: { kind: "already_running", materialized: false } }, { status: 202 }));
        (await rerunDataProfile("a1", "thread-1", opts))._unsafeUnwrap();
        (await rerunDataProfile("a1", undefined, opts))._unsafeUnwrap();
        expect(sent.map((s) => [s.method, s.url, s.body])).toEqual([
            ["POST", `${A}/data-profile/rerun`, { threadId: "thread-1" }],
            ["POST", `${A}/data-profile/rerun`, undefined],
        ]);
    });
});

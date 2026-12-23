/** The credential of a thread, as a wake reads it: the answer of the host before the cache of the process. */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { AuthContext } from "../../auth/types.js";
import { turnCredentials } from "../turn-credentials.js";

const threadId = "thread-credentials";
const wakeRead = (): Promise<AuthContext | undefined> => turnCredentials.resolve({ threadId }, { hostFirst: true });

// A test file that ran before in this process can leave its function.
beforeEach(() => {
    turnCredentials.setHostCredential(undefined);
});

afterEach(() => {
    turnCredentials.drop(threadId);
    turnCredentials.setHostCredential(undefined);
});

describe("the credential that a wake reads", () => {
    it("comes from the cache when the host has no function", async () => {
        const cached = makeLocalAuth();
        turnCredentials.put(threadId, cached);
        expect(await wakeRead()).toBe(cached);
    });

    it("is absent when the host gives none, and the cache keeps its entry", async () => {
        const cached = makeLocalAuth();
        turnCredentials.put(threadId, cached);
        turnCredentials.setHostCredential(() => undefined);
        expect(await wakeRead()).toBeUndefined();
        expect(turnCredentials.of({ threadId })).toBe(cached);
    });

    it("is absent when the cache loses its entry during the wait and the host gives none", async () => {
        turnCredentials.put(threadId, makeLocalAuth());
        turnCredentials.setHostCredential(() => {
            turnCredentials.drop(threadId);
            return undefined;
        });
        expect(await wakeRead()).toBeUndefined();
    });

    it.each([
        ["none", undefined],
        ["an older one", makeLocalAuth()],
    ])("is the one that a person puts during the wait, when the host gives %s", async (_name, ofTheHost) => {
        const opened = makeLocalAuth();
        turnCredentials.put(threadId, makeLocalAuth());
        turnCredentials.setHostCredential(() => {
            turnCredentials.put(threadId, opened);
            return ofTheHost;
        });
        expect(await wakeRead()).toBe(opened);
        expect(turnCredentials.of({ threadId })).toBe(opened);
    });

    it("replaces the entry of the last open when the host gives one", async () => {
        const ofTheHost = makeLocalAuth();
        turnCredentials.put(threadId, makeLocalAuth());
        turnCredentials.setHostCredential(() => ofTheHost);
        expect(await wakeRead()).toBe(ofTheHost);
        expect(turnCredentials.of({ threadId })).toBe(ofTheHost);
    });
});

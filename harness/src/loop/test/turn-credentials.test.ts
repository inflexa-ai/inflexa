/** The credential of a thread, as a wake reads it: the answer of the host before the cache of the process. */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { AuthContext } from "../../auth/types.js";
import { turnCredentials, type ThreadCredential } from "../turn-credentials.js";

const threadId = "thread-credentials";
const credentialIn = (org: string): ThreadCredential => ({ auth: makeLocalAuth(), identity: { user: "u1", org } });
const wakeRead = (): Promise<AuthContext | undefined> => turnCredentials.resolve({ threadId }, { hostFirst: true });

// A test file that ran before in this process can leave its function.
beforeEach(() => {
    turnCredentials.setHostCredential(undefined);
});

afterEach(() => {
    turnCredentials.drop(threadId);
    turnCredentials.setHostCredential(undefined);
});

describe("the credential that a sync function of the host gives", () => {
    it("comes with its person and its organization", () => {
        turnCredentials.setHostCredential(() => credentialIn("org-2"));
        expect(turnCredentials.of({ threadId })).toEqual(makeLocalAuth());
        expect(turnCredentials.identityOf(threadId)).toEqual({ user: "u1", org: "org-2" });
    });
});

describe("the credential that a wake reads", () => {
    it("comes from the cache when the host has no function", async () => {
        const cached = credentialIn("org-1");
        turnCredentials.put(threadId, cached);
        expect(await wakeRead()).toBe(cached.auth);
    });

    it("is absent when the host gives none, and the cache keeps its entry", async () => {
        const cached = credentialIn("org-1");
        turnCredentials.put(threadId, cached);
        turnCredentials.setHostCredential(() => undefined);
        expect(await wakeRead()).toBeUndefined();
        expect(turnCredentials.of({ threadId })).toBe(cached.auth);
    });

    it("is absent when the cache loses its entry during the wait and the host gives none", async () => {
        turnCredentials.put(threadId, credentialIn("org-1"));
        turnCredentials.setHostCredential(() => {
            turnCredentials.drop(threadId);
            return undefined;
        });
        expect(await wakeRead()).toBeUndefined();
    });

    it.each([
        ["none", undefined],
        ["an older one", credentialIn("org-1")],
    ])("is the one that a person puts during the wait, when the host gives %s", async (_name, ofTheHost) => {
        const opened = credentialIn("org-1");
        turnCredentials.put(threadId, credentialIn("org-1"));
        turnCredentials.setHostCredential(() => {
            turnCredentials.put(threadId, opened);
            return ofTheHost;
        });
        expect(await wakeRead()).toBe(opened.auth);
        expect(turnCredentials.of({ threadId })).toBe(opened.auth);
    });

    it("replaces the entry of the last open when the host gives one", async () => {
        const ofTheHost = credentialIn("org-2");
        turnCredentials.put(threadId, credentialIn("org-1"));
        turnCredentials.setHostCredential(() => ofTheHost);
        expect(await wakeRead()).toBe(ofTheHost.auth);
        expect(turnCredentials.of({ threadId })).toBe(ofTheHost.auth);
        expect(turnCredentials.identityOf(threadId)).toEqual({ user: "u1", org: "org-2" });
    });

    it("gives the credential that a person puts between two reads, and asks the host no more", async () => {
        let asks = 0;
        const opened = credentialIn("org-1");
        turnCredentials.put(threadId, credentialIn("org-1"));
        turnCredentials.setHostCredential(() => {
            asks += 1;
            throw new Error("the host does not answer");
        });
        const read = turnCredentials.reader({ threadId }, { hostFirst: true });
        await expect(read()).rejects.toThrow("the host does not answer");
        await expect(read()).rejects.toThrow("the host does not answer");
        turnCredentials.put(threadId, opened);
        expect(await read()).toBe(opened.auth);
        expect(asks).toBe(2);
    });

    it("gives no credential when the entry of the start goes between two reads and the host has none", async () => {
        turnCredentials.put(threadId, credentialIn("org-1"));
        let down = true;
        turnCredentials.setHostCredential(() => {
            if (down) throw new Error("the host does not answer");
            return undefined;
        });
        const read = turnCredentials.reader({ threadId }, { hostFirst: true });
        await expect(read()).rejects.toThrow("the host does not answer");
        turnCredentials.drop(threadId);
        down = false;
        expect(await read()).toBeUndefined();
    });
});

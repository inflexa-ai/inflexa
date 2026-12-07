import { describe, expect, test } from "bun:test";

import { NONCE_LIFETIME_MS } from "../../api/browser_session.ts";
import { BROWSER_SESSION_LIMIT, createBrowserSessionStore } from "../browser_session.ts";
import { isLowerHex } from "../../test_support/text_shapes.ts";
import { present } from "../../lib/present.ts";

/** A store on a clock that a test moves. */
function storeWithClock(): { store: ReturnType<typeof createBrowserSessionStore>; advance: (ms: number) => void } {
    let at = 1_000_000;
    return { store: createBrowserSessionStore(() => at), advance: (ms) => void (at += ms) };
}

describe("the nonces", () => {
    test("a nonce is 32 random bytes in hex, and it expires 60 s after the store makes it", () => {
        const { store } = storeWithClock();
        const first = store.issueNonce();
        expect(isLowerHex(first.nonce, 64)).toBe(true);
        expect(first.expiresAtMs).toBe(1_000_000 + NONCE_LIFETIME_MS);
        expect(store.issueNonce().nonce).not.toBe(first.nonce);
    });

    test("a nonce works one time", () => {
        const { store } = storeWithClock();
        const { nonce } = store.issueNonce();
        expect(store.consumeNonce(nonce)).toBe(true);
        expect(store.consumeNonce(nonce)).toBe(false);
    });

    test("an unknown nonce and an empty nonce do not work", () => {
        const { store } = storeWithClock();
        store.issueNonce();
        expect(store.consumeNonce("f".repeat(64))).toBe(false);
        expect(store.consumeNonce("")).toBe(false);
    });

    test("a nonce works at 59 s and does not work at 61 s", () => {
        const { store, advance } = storeWithClock();
        const early = store.issueNonce().nonce;
        const late = store.issueNonce().nonce;
        advance(59_000);
        expect(store.consumeNonce(early)).toBe(true);
        advance(2_000);
        expect(store.consumeNonce(late)).toBe(false);
    });

    test("the store keeps at most the limit of nonces, and the oldest goes first", () => {
        const { store } = storeWithClock();
        const issued = Array.from({ length: BROWSER_SESSION_LIMIT + 1 }, () => store.issueNonce().nonce);
        const [oldest = "", ...rest] = issued;
        expect(store.consumeNonce(oldest)).toBe(false);
        for (const nonce of rest) expect(store.consumeNonce(nonce)).toBe(true);
    });
});

describe("the sessions", () => {
    test("a session secret is 32 random bytes in hex, and the store knows it", () => {
        const { store } = storeWithClock();
        const secret = store.openSession();
        expect(isLowerHex(secret, 64)).toBe(true);
        expect(store.hasSession(secret)).toBe(true);
        expect(store.openSession()).not.toBe(secret);
    });

    test("an unknown secret and an empty secret name no session", () => {
        const { store } = storeWithClock();
        store.openSession();
        expect(store.hasSession("f".repeat(64))).toBe(false);
        expect(store.hasSession("")).toBe(false);
    });

    test("a session does not expire with time", () => {
        const { store, advance } = storeWithClock();
        const secret = store.openSession();
        advance(24 * 60 * 60 * 1000);
        expect(store.hasSession(secret)).toBe(true);
    });

    test("the store keeps at most the limit of sessions, and the oldest goes first", () => {
        const { store } = storeWithClock();
        const secrets = Array.from({ length: BROWSER_SESSION_LIMIT + 1 }, () => store.openSession());
        const [oldest = "", ...rest] = secrets;
        expect(store.hasSession(oldest)).toBe(false);
        for (const secret of rest) expect(store.hasSession(secret)).toBe(true);
    });

    test("a nonce is not a session secret", () => {
        const { store } = storeWithClock();
        const { nonce } = store.issueNonce();
        expect(store.hasSession(nonce)).toBe(false);
    });
});

describe("the count and the clear of the sessions", () => {
    test("the count follows each session that the store makes, up to the limit", () => {
        const { store } = storeWithClock();
        expect(store.count()).toBe(0);
        store.openSession();
        expect(store.count()).toBe(1);
        for (let i = 0; i < BROWSER_SESSION_LIMIT + 3; i++) store.openSession();
        expect(store.count()).toBe(BROWSER_SESSION_LIMIT);
    });

    test("the clear ends each session: no secret works after it, and a new session works", () => {
        const { store } = storeWithClock();
        const secrets = [store.openSession(), store.openSession()];
        store.clear();
        expect(store.count()).toBe(0);
        for (const secret of secrets) expect(store.hasSession(secret)).toBe(false);
        const fresh = store.openSession();
        expect(store.hasSession(fresh)).toBe(true);
        expect(store.count()).toBe(1);
    });

    test("the clear ends each nonce that is not used: a nonce of before it is refused after it, and a new nonce works", () => {
        const { store } = storeWithClock();
        const before = [store.issueNonce().nonce, store.issueNonce().nonce];
        store.clear();
        for (const nonce of before) expect(store.consumeNonce(nonce)).toBe(false);
        expect(store.consumeNonce(store.issueNonce().nonce)).toBe(true);
    });
});

// A restart hands the sessions to the successor by their digests: the successor knows each cookie of the predecessor,
// and no secret leaves the process.
describe("the handover of the sessions", () => {
    const sha256 = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");

    test("the digests are the SHA-256 of each secret, oldest first, and hold no secret", () => {
        const { store } = storeWithClock();
        const first = store.openSession();
        const second = store.openSession();
        const digests = store.digests();
        expect(digests).toEqual([sha256(first), sha256(second)]);
        expect(digests).not.toContain(first);
        expect(digests).not.toContain(second);
    });

    test("a store that adopts the digests knows each original secret, and no other secret", () => {
        const { store: predecessor } = storeWithClock();
        const secrets = [predecessor.openSession(), predecessor.openSession()];
        const { store: successor } = storeWithClock();

        successor.adopt(predecessor.digests());

        for (const secret of secrets) expect(successor.hasSession(secret)).toBe(true);
        expect(successor.hasSession(predecessor.openSession())).toBe(false);
        // A digest is not a secret: a cookie that presents the digest names no session.
        expect(successor.hasSession(present(predecessor.digests()[0]))).toBe(false);
        expect(successor.count()).toBe(2);
    });

    test("an adopted session is a session like each other: the clear ends it", () => {
        const { store: predecessor } = storeWithClock();
        const secret = predecessor.openSession();
        const { store: successor } = storeWithClock();
        successor.adopt(predecessor.digests());
        successor.clear();
        expect(successor.hasSession(secret)).toBe(false);
    });

    test("adopt keeps the limit: at the limit plus one, the oldest digest goes", () => {
        const { store: predecessor } = storeWithClock();
        const secrets = Array.from({ length: BROWSER_SESSION_LIMIT }, () => predecessor.openSession());
        const { store: successor } = storeWithClock();
        const own = successor.openSession();

        successor.adopt(predecessor.digests());

        expect(successor.count()).toBe(BROWSER_SESSION_LIMIT);
        expect(successor.hasSession(own)).toBe(false);
        for (const secret of secrets) expect(successor.hasSession(secret)).toBe(true);
    });

    test("adopt of a digest that the store holds drops no session, also at the limit", () => {
        const { store } = storeWithClock();
        const secrets = Array.from({ length: BROWSER_SESSION_LIMIT }, () => store.openSession());

        store.adopt([sha256(present(secrets[0])), sha256(present(secrets[BROWSER_SESSION_LIMIT - 1]))]);

        expect(store.count()).toBe(BROWSER_SESSION_LIMIT);
        for (const secret of secrets) expect(store.hasSession(secret)).toBe(true);
    });

    test("a digest twice in one handover is one session", () => {
        const { store } = storeWithClock();
        store.adopt([sha256("secret-a"), sha256("secret-a")]);
        expect(store.count()).toBe(1);
        expect(store.hasSession("secret-a")).toBe(true);
    });

    test("adopt of the limit plus one digests keeps the newest ones", () => {
        const { store: predecessor } = storeWithClock();
        const older = predecessor.openSession();
        const digests = [sha256(older), ...Array.from({ length: BROWSER_SESSION_LIMIT }, (_, i) => sha256(`secret-${i}`))];
        const { store: successor } = storeWithClock();

        successor.adopt(digests);

        expect(successor.count()).toBe(BROWSER_SESSION_LIMIT);
        expect(successor.hasSession(older)).toBe(false);
        expect(successor.hasSession("secret-0")).toBe(true);
        expect(successor.hasSession(`secret-${BROWSER_SESSION_LIMIT - 1}`)).toBe(true);
    });
});

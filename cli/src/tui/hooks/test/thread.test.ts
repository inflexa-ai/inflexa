import { afterEach, describe, expect, test } from "bun:test";
import { errAsync, okAsync, ResultAsync } from "neverthrow";
import { createRoot } from "solid-js";
import { createStore } from "solid-js/store";

import type { ThreadSummary } from "../../../api/conversation.ts";
import type { ClientError } from "../../../client/api.ts";
import type { Workspace } from "../../contexts/workspace.ts";
import type { Notice } from "../../theme.ts";
import type { Analysis } from "../../../types/analysis.ts";
import { asStr256 } from "../../../lib/types.ts";
import { buildAnalysis, buildWorkspace } from "../../../test_support/builders.ts";
import { conversationSummary, reportSummary } from "../../../test_support/threads.ts";
import { __resetBootForTest, __setBootStateForTest, type BootState } from "../boot.ts";
import { setChatStatus } from "../status.ts";
import { __resetOpenThreadForTest, openThread, refreshOpenThread, resolveThreadId, watchOpenThread, type ThreadOpts } from "../thread.ts";
import { present } from "../../../lib/present.ts";

// The open-thread store is a module singleton (one chat screen at a time) and so are the boot phase
// and the chat status the watch reads, so every case resets all three — otherwise an in-flight
// resolution, a bound snapshot, or a left-over `busy` leaks into the next test (the watch seeds its
// down-edge from the status live at mount).
afterEach(() => {
    __resetOpenThreadForTest();
    __resetBootForTest();
    setChatStatus("idle");
});

// A failed request to the server: the client error the listing and the row read give instead of a row.
const serverGone: ClientError = { type: "unreachable", reason: "connection_failed", baseUrl: "http://test", cause: new Error("boom") };

const ANALYSIS = buildAnalysis({ id: "analysis-alpha" });
// A second analysis, so a case that swaps the open scope can tell "resolved the new one" apart from
// "resolved again".
const OTHER_ANALYSIS = buildAnalysis({ id: "analysis-beta", name: asStr256("Beta") });

function threadRow(over: Partial<ThreadSummary> = {}): ThreadSummary {
    // The resolver and the rail read only live rows, so the fixture carries no tombstone.
    return conversationSummary({ id: "thread-1", resourceId: ANALYSIS.id, ...over });
}

/**
 * Options plus recorders for every request the resolution/read sends: the conversation resolves it saw (the
 * analysis id), the row reads (the thread id, and the analysis that scopes it), and the notices it raised.
 */
function makeOpts(over: Partial<ThreadOpts> = {}): {
    opts: ThreadOpts;
    resolutions: string[];
    reads: string[];
    readScopes: string[];
    notices: Notice[];
} {
    const resolutions: string[] = [];
    const reads: string[] = [];
    const readScopes: string[] = [];
    const notices: Notice[] = [];
    const base: ThreadOpts = {
        ready: () => true,
        resolveConversation: (analysisId) => {
            resolutions.push(analysisId);
            return okAsync(threadRow({ id: `thread-${analysisId}`, resourceId: analysisId }));
        },
        getThread: (analysisId, threadId) => {
            readScopes.push(analysisId);
            reads.push(threadId);
            return okAsync(null);
        },
        notify: (n) => {
            notices.push(n);
        },
    };
    return { opts: { ...base, ...over }, resolutions, reads, readScopes, notices };
}

describe("resolveThreadId", () => {
    test("resolves the canonical conversation id from the server for the analysis", async () => {
        const t = makeOpts({ resolveConversation: () => okAsync(threadRow({ id: "thread-canonical" })) });

        expect(await resolveThreadId(ANALYSIS.id, t.opts)).toBe("thread-canonical");
        expect(t.notices).toEqual([]);
    });

    test("scopes the conversation resolution to the requested analysis", async () => {
        const t = makeOpts();
        expect(await resolveThreadId(ANALYSIS.id, t.opts)).toBe(`thread-${ANALYSIS.id}`);
        expect(t.resolutions).toEqual([ANALYSIS.id]);
        expect(t.notices).toEqual([]);
    });

    test("a server that is not ready resolves to null and issues NO request", async () => {
        const t = makeOpts({ ready: () => false });
        expect(await resolveThreadId(ANALYSIS.id, t.opts)).toBeNull();
        expect(t.resolutions).toEqual([]);
    });

    test("a failed resolution returns null and raises a warn notice instead of minting an id", async () => {
        const t = makeOpts({ resolveConversation: () => errAsync(serverGone) });
        const resolved = await resolveThreadId(ANALYSIS.id, t.opts);

        expect(resolved).toBeNull();
        expect(t.notices).toHaveLength(1);
        expect(t.notices[0]?.kind).toBe("warn");
        expect(t.notices[0]?.text).toContain("Could not open this analysis's conversation");
    });
});

describe("refreshOpenThread — the snapshot ladder", () => {
    test("a live row loads, carrying the pg-owned title", async () => {
        const t = makeOpts({ getThread: () => okAsync(threadRow({ title: "Variant burden sweep" })) });
        await refreshOpenThread(ANALYSIS.id, "thread-1", t.opts);

        const snap = openThread();
        expect(snap.kind).toBe("loaded");
        if (snap.kind === "loaded") expect(snap.thread.title).toBe("Variant burden sweep");
    });

    test("a bound id with no row is absent — a minted identity awaiting its first turn", async () => {
        const t = makeOpts();
        await refreshOpenThread(ANALYSIS.id, "thread-1", t.opts);
        expect(openThread().kind).toBe("absent");
        expect(t.reads).toEqual(["thread-1"]);
        // The server scopes the read to the analysis in the path, so the read names the open analysis.
        expect(t.readScopes).toEqual([ANALYSIS.id]);
    });

    test("a failed read degrades to unavailable, never a crash", async () => {
        const t = makeOpts({ getThread: () => errAsync(serverGone) });
        await refreshOpenThread(ANALYSIS.id, "thread-1", t.opts);
        expect(openThread().kind).toBe("unavailable");
    });

    test("a null thread id resets to unresolved and issues no query", async () => {
        const loaded = makeOpts({ getThread: () => okAsync(threadRow()) });
        await refreshOpenThread(ANALYSIS.id, "thread-1", loaded.opts);
        expect(openThread().kind).toBe("loaded");

        const t = makeOpts();
        await refreshOpenThread(ANALYSIS.id, null, t.opts);
        expect(openThread().kind).toBe("unresolved");
        expect(t.reads).toEqual([]);
    });

    test("a null analysis resets to unresolved and issues no query: a thread read needs the analysis that scopes it", async () => {
        const t = makeOpts();
        await refreshOpenThread(null, "thread-1", t.opts);
        expect(openThread().kind).toBe("unresolved");
        expect(t.reads).toEqual([]);
    });

    test("a server that is not ready resets to unresolved and issues no query", async () => {
        const t = makeOpts({ ready: () => false });
        await refreshOpenThread(ANALYSIS.id, "thread-1", t.opts);
        expect(openThread().kind).toBe("unresolved");
        expect(t.reads).toEqual([]);
    });

    test("an older read that lands LAST does not clobber the newer one", async () => {
        // A rapid session swap interleaves the row reads and the OLDER can resolve last; the generation
        // token must make the newest read STARTED win.
        let releaseOld!: () => void;
        const oldGate = new Promise<void>((r) => {
            releaseOld = r;
        });
        const oldRows = makeOpts({
            getThread: () => ResultAsync.fromSafePromise(oldGate.then(() => threadRow({ id: "thread-old", title: "Older thread" }))),
        });
        const newRows = makeOpts({ getThread: () => okAsync(threadRow({ id: "thread-new", title: "Newer thread" })) });

        const oldRead = refreshOpenThread(ANALYSIS.id, "thread-old", oldRows.opts); // parks on its gate
        await refreshOpenThread(ANALYSIS.id, "thread-new", newRows.opts); // starts later, settles first

        releaseOld();
        await oldRead;

        const snap = openThread();
        expect(snap.kind).toBe("loaded");
        if (snap.kind === "loaded") expect(snap.thread.title).toBe("Newer thread");
    });

    test("a read for a DIFFERENT thread blanks the rail synchronously, before the new row lands", async () => {
        // The read is a full server round-trip. Without a synchronous reset the SESSION rail would keep
        // painting the thread the user swapped (or deleted) away from for that entire window.
        const loaded = makeOpts({ getThread: () => okAsync(threadRow({ id: "thread-a", title: "Alpha conversation" })) });
        await refreshOpenThread(ANALYSIS.id, "thread-a", loaded.opts);
        expect(openThread().kind).toBe("loaded");

        let releaseNext!: () => void;
        const gate = new Promise<void>((r) => {
            releaseNext = r;
        });
        const gated = makeOpts({
            getThread: () => ResultAsync.fromSafePromise(gate.then(() => threadRow({ id: "thread-b", title: "Beta conversation" }))),
        });

        const pending = refreshOpenThread(ANALYSIS.id, "thread-b", gated.opts);
        // Deliberately NOT awaited: the reset has to land in the same turn the swap is requested.
        expect(openThread().kind).toBe("unresolved");

        releaseNext();
        await pending;
        const snap = openThread();
        expect(snap.kind).toBe("loaded");
        if (snap.kind === "loaded") expect(snap.thread.title).toBe("Beta conversation");
    });

    test("a re-read of the SAME thread leaves the loaded row standing — no placeholder flicker", async () => {
        // The rename poke and the post-turn re-read both target the bound thread; blanking there would
        // flash "runtime not ready" over a row that is still correct.
        const loaded = makeOpts({ getThread: () => okAsync(threadRow({ id: "thread-a", title: "Alpha conversation" })) });
        await refreshOpenThread(ANALYSIS.id, "thread-a", loaded.opts);

        let releaseRename!: () => void;
        const gate = new Promise<void>((r) => {
            releaseRename = r;
        });
        const gated = makeOpts({
            getThread: () => ResultAsync.fromSafePromise(gate.then(() => threadRow({ id: "thread-a", title: "Renamed conversation" }))),
        });

        const pending = refreshOpenThread(ANALYSIS.id, "thread-a", gated.opts);
        const during = openThread();
        expect(during.kind).toBe("loaded");
        if (during.kind === "loaded") expect(during.thread.title).toBe("Alpha conversation");

        releaseRename();
        await pending;
        const after = openThread();
        expect(after.kind).toBe("loaded");
        if (after.kind === "loaded") expect(after.thread.title).toBe("Renamed conversation");
    });

    // The report child and the conversation it was spawned from. The refresh reads BOTH through the one
    // `getThread` option, so a fake that ignored the id could answer the parent read with the child row
    // and still look correct — every case below drives an id-keyed table for that reason.
    const PARENT = threadRow({ id: "thread-parent", title: "Cohort survival questions" });
    const CHILD = reportSummary({ resourceId: ANALYSIS.id, id: "thread-report", parentThreadId: PARENT.id });

    /** A `getThread` fake over a fixed row set, keyed by thread id as the server keys it, recording each read. */
    function rowsByThreadId(rows: ThreadSummary[], reads: string[]): ThreadOpts["getThread"] {
        const table = new Map(rows.map((r) => [r.id, r]));
        return (_analysisId, threadId) => {
            reads.push(threadId);
            return okAsync(table.get(threadId) ?? null);
        };
    }

    test("a report child carries the conversation it was spawned from", async () => {
        const reads: string[] = [];
        const t = makeOpts({ getThread: rowsByThreadId([CHILD, PARENT], reads) });
        await refreshOpenThread(ANALYSIS.id, CHILD.id, t.opts);

        const snap = openThread();
        expect(snap.kind).toBe("loaded");
        if (snap.kind === "loaded") {
            expect(snap.thread.id).toBe(CHILD.id);
            expect(snap.parent).toEqual({ threadId: PARENT.id, title: "Cohort survival questions" });
        }
        // The second read is by the PARENT's id, so a lookup aimed at the wrong row cannot pass here.
        expect(reads).toEqual([CHILD.id, PARENT.id]);
    });

    test("a conversation issues no second read at all", async () => {
        const reads: string[] = [];
        const t = makeOpts({ getThread: rowsByThreadId([PARENT], reads) });
        await refreshOpenThread(ANALYSIS.id, PARENT.id, t.opts);

        const snap = openThread();
        expect(snap.kind).toBe("loaded");
        if (snap.kind === "loaded") expect(snap.parent).toBeUndefined();
        expect(reads).toEqual([PARENT.id]);
    });

    test("a report row whose parent link is gone reads no parent", async () => {
        // The store writes the link and the spawn point together, so a row carrying neither names
        // nothing to read — and the rail renders the kind alone rather than waiting on a query.
        const reads: string[] = [];
        const { parentThreadId: _link, parentSeq: _anchor, ...orphan } = reportSummary({ resourceId: ANALYSIS.id, id: "thread-orphan" });
        const t = makeOpts({ getThread: rowsByThreadId([orphan], reads) });
        await refreshOpenThread(ANALYSIS.id, orphan.id, t.opts);

        const snap = openThread();
        expect(snap.kind).toBe("loaded");
        if (snap.kind === "loaded") expect(snap.parent).toBeUndefined();
        expect(reads).toEqual([orphan.id]);
    });

    test("a failed parent read keeps the loaded row and leaves the parent empty", async () => {
        // Which session is open stays true whether or not its parent resolved, so a blinking server
        // must cost the context line and nothing else.
        const t = makeOpts({ getThread: (_analysisId, threadId) => (threadId === CHILD.id ? okAsync(CHILD) : errAsync(serverGone)) });
        await refreshOpenThread(ANALYSIS.id, CHILD.id, t.opts);

        const snap = openThread();
        expect(snap.kind).toBe("loaded");
        if (snap.kind === "loaded") {
            expect(snap.thread.id).toBe(CHILD.id);
            expect(snap.parent).toBeUndefined();
        }
    });

    test("a parent that resolves to no row keeps the loaded row", async () => {
        // A normal state, never a fault: the read hides an archived row, and another instance can move
        // a thread the scope still names.
        const reads: string[] = [];
        const t = makeOpts({ getThread: rowsByThreadId([CHILD], reads) });
        await refreshOpenThread(ANALYSIS.id, CHILD.id, t.opts);

        const snap = openThread();
        expect(snap.kind).toBe("loaded");
        if (snap.kind === "loaded") expect(snap.parent).toBeUndefined();
        expect(reads).toEqual([CHILD.id, PARENT.id]);
    });

    test("the loaded row lands BEFORE the parent read settles", async () => {
        // The parent is a second round trip. Holding the row until it lands would blank the rail for
        // that whole window; publishing first gives a titleless kind line and then fills it in.
        let releaseParent!: () => void;
        const gate = new Promise<void>((r) => {
            releaseParent = r;
        });
        const t = makeOpts({
            getThread: (_analysisId, threadId) => (threadId === CHILD.id ? okAsync(CHILD) : ResultAsync.fromSafePromise(gate.then(() => PARENT))),
        });

        const pending = refreshOpenThread(ANALYSIS.id, CHILD.id, t.opts);
        await settle();
        const during = openThread();
        expect(during.kind).toBe("loaded");
        if (during.kind === "loaded") expect(during.parent).toBeUndefined();

        releaseParent();
        await pending;
        const after = openThread();
        expect(after.kind).toBe("loaded");
        if (after.kind === "loaded") expect(after.parent?.title).toBe(PARENT.title);
    });

    test("a re-read of the SAME thread keeps the parent across the round trip", async () => {
        // The post-turn refresh and the rename poke both re-read a thread the snapshot already
        // describes. Dropping the parent until the second read lands would blank the rail's context
        // line on every turn — the blink the same-id rule keeps off the row itself.
        const settled = makeOpts({ getThread: rowsByThreadId([CHILD, PARENT], []) });
        await refreshOpenThread(ANALYSIS.id, CHILD.id, settled.opts);

        let releaseParent!: () => void;
        const gate = new Promise<void>((r) => {
            releaseParent = r;
        });
        const again = makeOpts({
            getThread: (_analysisId, threadId) => (threadId === CHILD.id ? okAsync(CHILD) : ResultAsync.fromSafePromise(gate.then(() => PARENT))),
        });
        const pending = refreshOpenThread(ANALYSIS.id, CHILD.id, again.opts);
        await settle();

        const during = openThread();
        expect(during.kind).toBe("loaded");
        if (during.kind === "loaded") expect(during.parent?.title).toBe(PARENT.title);

        releaseParent();
        await pending;
    });

    test("a row that left its parent drops the carried one rather than naming the conversation it left", async () => {
        // The carry is keyed on the link the FRESH row states, so a re-read that finds the child under
        // a different parent — or under none — never describes it by the one it no longer belongs to.
        const settled = makeOpts({ getThread: rowsByThreadId([CHILD, PARENT], []) });
        await refreshOpenThread(ANALYSIS.id, CHILD.id, settled.opts);

        const { parentThreadId: _link, parentSeq: _anchor, ...orphaned } = CHILD;
        const after = makeOpts({ getThread: rowsByThreadId([orphaned], []) });
        await refreshOpenThread(ANALYSIS.id, CHILD.id, after.opts);

        const snap = openThread();
        expect(snap.kind).toBe("loaded");
        if (snap.kind === "loaded") expect(snap.parent).toBeUndefined();
    });

    test("a swap during the parent read discards that parent, exactly as it discards a row", async () => {
        // Both writes ride one generation token, so the newest refresh STARTED still wins — otherwise a
        // slow parent would land on the conversation the user swapped to and name it a report.
        let releaseParent!: () => void;
        const gate = new Promise<void>((r) => {
            releaseParent = r;
        });
        const stale = makeOpts({
            getThread: (_analysisId, threadId) => (threadId === CHILD.id ? okAsync(CHILD) : ResultAsync.fromSafePromise(gate.then(() => PARENT))),
        });

        const pending = refreshOpenThread(ANALYSIS.id, CHILD.id, stale.opts);
        await settle(); // the child row has landed; the parent read is parked on its gate

        const next = makeOpts({ getThread: () => okAsync(threadRow({ id: "thread-next", title: "Newer conversation" })) });
        await refreshOpenThread(ANALYSIS.id, "thread-next", next.opts);

        releaseParent();
        await pending;

        const snap = openThread();
        expect(snap.kind).toBe("loaded");
        if (snap.kind === "loaded") {
            expect(snap.thread.id).toBe("thread-next");
            expect(snap.parent).toBeUndefined();
        }
    });

    test("a swap to an unbound scope is not later overwritten by the previous scope's slow read", async () => {
        // The unresolved path bumps the generation BEFORE its guards, so an in-flight older read that
        // resolves afterwards cannot repaint the rail with the thread the user just swapped away from.
        let releaseOld!: () => void;
        const oldGate = new Promise<void>((r) => {
            releaseOld = r;
        });
        const oldRows = makeOpts({ getThread: () => ResultAsync.fromSafePromise(oldGate.then(() => threadRow({ title: "Swapped away" }))) });

        const oldRead = refreshOpenThread(ANALYSIS.id, "thread-old", oldRows.opts);
        await refreshOpenThread(ANALYSIS.id, null, makeOpts().opts);
        expect(openThread().kind).toBe("unresolved");

        releaseOld();
        await oldRead;
        expect(openThread().kind).toBe("unresolved");
    });
});

// `watchOpenThread` reads and writes only the analysis and the thread id of the workspace scope. A real
// `createStore` (not a plain object) so the bind effect re-runs when the scope changes, exactly as the
// live workspace store drives it.

/**
 * A reactive workspace stand-in whose `openSession` writes the scope and records the bound ids.
 *
 * `setAnalysis` writes the analysis WITHOUT binding a thread — a state production never reaches
 * (every `openSession` under `ready` carries a non-null id), so it exists only to drive the watch's
 * in-flight marker into the interleaving that invariant currently rules out.
 */
function reactiveWorkspace(
    analysis: Analysis | null,
    sessionId: string | null,
): { ws: Workspace; bound: (string | null)[]; setAnalysis: (next: Analysis) => void } {
    const bound: (string | null)[] = [];
    // The method references `setStore` from this destructuring — created now, invoked only later, the
    // same shape `createWorkspace` uses for its sole scope writer.
    const [store, setStore] = createStore(
        buildWorkspace({
            analysis,
            sessionId,
            openSession(threadId, workingDir, next) {
                bound.push(threadId);
                setStore({ analysis: next, sessionId: threadId, workingDir });
            },
        }),
    );
    return { ws: store, bound, setAnalysis: (next) => setStore({ analysis: next }) };
}

/** Mount `watchOpenThread` in a disposable reactive root; returns the dispose so the test tears it down. */
function mountWatch(ws: Workspace, opts: ThreadOpts): () => void {
    let dispose!: () => void;
    createRoot((d) => {
        dispose = d;
        watchOpenThread(ws, opts);
    });
    return dispose;
}

/** Let the ready-edge resolution's promise chain settle (the effect returns before its listing resolves). */
async function settle(): Promise<void> {
    await Promise.sleep(0);
}

/** A fresh `ready` boot state — a NEW object each call, so re-seeding it is an observable signal edge. */
function ready(): BootState {
    return { phase: "ready", model: "claude-test", connection: { provider: "anthropic", mode: "cliproxy" } };
}

describe("watchOpenThread — the ready-edge bind", () => {
    test("ready + an open analysis + no bound thread resolves exactly once into the scope", async () => {
        const t = makeOpts({ resolveConversation: () => okAsync(threadRow({ id: "thread-resumed" })) });
        const w = reactiveWorkspace(ANALYSIS, null);
        const dispose = mountWatch(w.ws, t.opts);
        try {
            expect(w.bound).toEqual([]); // boot idle at mount → nothing resolved

            __setBootStateForTest(ready());
            await settle();

            expect(w.bound).toEqual(["thread-resumed"]);
            expect(w.ws.sessionId).toBe("thread-resumed");
        } finally {
            dispose();
        }
    });

    test("a thread already bound at the ready edge is left alone — no request is even issued", async () => {
        const t = makeOpts({ resolveConversation: () => okAsync(threadRow({ id: "thread-from-store" })) });
        const w = reactiveWorkspace(ANALYSIS, "thread-palette-bound");
        const dispose = mountWatch(w.ws, t.opts);
        try {
            __setBootStateForTest(ready());
            await settle();

            expect(w.bound).toEqual([]);
            expect(w.ws.sessionId).toBe("thread-palette-bound");
        } finally {
            dispose();
        }
    });

    test("a thread bound WHILE the resolution is in flight is not overwritten by it", async () => {
        let release!: () => void;
        const gate = new Promise<void>((r) => {
            release = r;
        });
        const t = makeOpts({
            resolveConversation: () => ResultAsync.fromSafePromise(gate.then(() => threadRow({ id: "thread-stale" }))),
        });
        const w = reactiveWorkspace(ANALYSIS, null);
        const dispose = mountWatch(w.ws, t.opts);
        try {
            __setBootStateForTest(ready());
            await settle();
            expect(w.ws.sessionId).toBeNull();

            w.ws.openSession("thread-palette-bound", "/work", ANALYSIS);

            release();
            await settle();

            expect(w.ws.sessionId).toBe("thread-palette-bound");
            expect(w.bound).toEqual(["thread-palette-bound"]);
        } finally {
            dispose();
        }
    });

    test("a ready flap during the resolution does not start a second one", async () => {
        let release!: () => void;
        const gate = new Promise<void>((r) => {
            release = r;
        });
        let calls = 0;
        const t = makeOpts({
            resolveConversation: () => {
                calls += 1;
                return ResultAsync.fromSafePromise(gate.then(() => threadRow({ id: "thread-once" })));
            },
        });
        const w = reactiveWorkspace(ANALYSIS, null);
        const dispose = mountWatch(w.ws, t.opts);
        try {
            __setBootStateForTest(ready());
            await settle();
            expect(calls).toBe(1);

            __setBootStateForTest({ phase: "booting" });
            __setBootStateForTest(ready());
            await settle();
            expect(calls).toBe(1);

            release();
            await settle();

            expect(w.bound).toEqual(["thread-once"]);
        } finally {
            dispose();
        }
    });

    test("a settling resolution releases only its OWN in-flight marker", async () => {
        const gates = new Map<string, () => void>();
        const called: string[] = [];
        const t = makeOpts({
            resolveConversation: (analysisId) => {
                called.push(analysisId);
                return ResultAsync.fromSafePromise(new Promise<void>((r) => gates.set(analysisId, r)).then(() => threadRow({ id: `thread-${analysisId}` })));
            },
        });
        const w = reactiveWorkspace(ANALYSIS, null);
        const dispose = mountWatch(w.ws, t.opts);
        try {
            __setBootStateForTest(ready());
            await settle();
            expect(called).toEqual([ANALYSIS.id]);

            w.setAnalysis(OTHER_ANALYSIS);
            await settle();
            expect(called).toEqual([ANALYSIS.id, OTHER_ANALYSIS.id]);

            present(gates.get(ANALYSIS.id))();
            await settle();

            __setBootStateForTest({ phase: "booting" });
            __setBootStateForTest(ready());
            await settle();
            expect(called).toEqual([ANALYSIS.id, OTHER_ANALYSIS.id]);

            present(gates.get(OTHER_ANALYSIS.id))();
            await settle();
            expect(w.bound).toEqual([`thread-${OTHER_ANALYSIS.id}`]);
        } finally {
            dispose();
        }
    });

    test("a resolution that THROWS does not wedge the analysis — the next ready edge tries again", async () => {
        let attempts = 0;
        const t = makeOpts({
            resolveConversation: () => {
                attempts += 1;
                return attempts === 1
                    ? ResultAsync.fromSafePromise<ThreadSummary, ClientError>(Promise.reject(new Error("the client blew up")))
                    : okAsync(threadRow({ id: "thread-second-try" }));
            },
        });
        const w = reactiveWorkspace(ANALYSIS, null);
        const dispose = mountWatch(w.ws, t.opts);
        try {
            __setBootStateForTest(ready());
            await settle();
            expect(attempts).toBe(1);
            expect(w.bound).toEqual([]);

            __setBootStateForTest({ phase: "booting" });
            __setBootStateForTest(ready());
            await settle();

            expect(attempts).toBe(2);
            expect(w.bound).toEqual(["thread-second-try"]);
        } finally {
            dispose();
        }
    });

    test("a boot flap while a failing lookup is in flight still retries and binds the conversation", async () => {
        let releaseFirst!: () => void;
        const firstGate = new Promise<void>((r) => {
            releaseFirst = r;
        });
        let attempts = 0;
        const t = makeOpts({
            retryDelayMs: 10,
            resolveConversation: () => {
                attempts += 1;
                if (attempts === 1) {
                    return ResultAsync.fromPromise(
                        firstGate.then(() => Promise.reject(new Error("server unavailable"))),
                        () => serverGone,
                    );
                }
                return okAsync(threadRow({ id: "thread-recovered" }));
            },
        });
        const w = reactiveWorkspace(ANALYSIS, null);
        const dispose = mountWatch(w.ws, t.opts);
        try {
            __setBootStateForTest(ready());
            await settle();
            expect(attempts).toBe(1);

            // Boot flaps while the first lookup is still pending.
            __setBootStateForTest({ phase: "booting" });
            __setBootStateForTest(ready());
            await settle();
            expect(attempts).toBe(1);

            // The first lookup now fails; the retry timer survives the flap and recovers the bind.
            releaseFirst();
            await Promise.sleep(30);
            expect(attempts).toBe(2);
            expect(w.bound).toEqual(["thread-recovered"]);
        } finally {
            dispose();
        }
    });

    test("ready with no analysis open binds nothing", async () => {
        const t = makeOpts({ resolveConversation: () => okAsync(threadRow()) });
        const w = reactiveWorkspace(null, null);
        const dispose = mountWatch(w.ws, t.opts);
        try {
            __setBootStateForTest(ready());
            await settle();
            expect(w.bound).toEqual([]);
            expect(t.resolutions).toEqual([]);
        } finally {
            dispose();
        }
    });

    test("a null resolution (a server that is not ready behind the ready phase) leaves the scope unbound", async () => {
        const t = makeOpts({ ready: () => false });
        const w = reactiveWorkspace(ANALYSIS, null);
        const dispose = mountWatch(w.ws, t.opts);
        try {
            __setBootStateForTest(ready());
            await settle();
            expect(w.bound).toEqual([]);
            expect(w.ws.sessionId).toBeNull();
        } finally {
            dispose();
        }
    });
});

describe("watchOpenThread — the row tracker", () => {
    test("the bound thread's row lands in the snapshot once boot is ready", async () => {
        const t = makeOpts({
            resolveConversation: () => okAsync(threadRow({ id: "thread-resumed", title: "Pathway enrichment" })),
            getThread: () => okAsync(threadRow({ id: "thread-resumed", title: "Pathway enrichment" })),
        });
        const w = reactiveWorkspace(ANALYSIS, null);
        const dispose = mountWatch(w.ws, t.opts);
        try {
            __setBootStateForTest(ready());
            await settle();

            const snap = openThread();
            expect(snap.kind).toBe("loaded");
            if (snap.kind === "loaded") expect(snap.thread.title).toBe("Pathway enrichment");
        } finally {
            dispose();
        }
    });

    test("the row read names the analysis of the open scope", async () => {
        const t = makeOpts();
        const w = reactiveWorkspace(OTHER_ANALYSIS, "thread-1");
        const dispose = mountWatch(w.ws, t.opts);
        try {
            __setBootStateForTest(ready());
            await settle();
            expect(t.reads).toEqual(["thread-1"]);
            expect(t.readScopes).toEqual([OTHER_ANALYSIS.id]);
        } finally {
            dispose();
        }
    });

    test("a completed turn re-reads the row, so the row the FIRST turn created reaches the rail", async () => {
        // The first turn creates the row (and seeds its title from the message) under an unchanged bound
        // id and boot phase — no other edge fires — so without the turn-completion re-read the SESSION
        // section would read "new conversation" for the rest of the session.
        let row: ThreadSummary | null = null;
        const t = makeOpts({ getThread: () => okAsync(row) });
        const w = reactiveWorkspace(ANALYSIS, "thread-1");
        const dispose = mountWatch(w.ws, t.opts);
        try {
            __setBootStateForTest(ready());
            await settle();
            expect(openThread().kind).toBe("absent"); // the identity is bound; its row does not exist yet

            row = threadRow({ id: "thread-1", title: "Kinase inhibitor screen" });
            setChatStatus("busy");
            setChatStatus("idle");
            await settle();

            const snap = openThread();
            expect(snap.kind).toBe("loaded");
            if (snap.kind === "loaded") expect(snap.thread.title).toBe("Kinase inhibitor screen");
        } finally {
            dispose();
        }
    });

    test("a turn that FAILS still re-reads: the row it created is the one the rail is missing", async () => {
        // The thread row and its title are written up front, before the agent runs, so a turn that fails
        // afterwards has still created exactly what this refresh collects — and it settles on `error`,
        // never `idle`. Keying the edge on `idle` alone leaves a chat whose FIRST turn failed reading
        // "new conversation" for the rest of the session, with a real titled row sitting in Postgres.
        // An overridden `getThread` records nothing in the base recorder, so count here.
        let reads = 0;
        const t = makeOpts({
            getThread: () => {
                reads += 1;
                return okAsync(threadRow({ title: "Seeded by the failed turn" }));
            },
        });
        const w = reactiveWorkspace(ANALYSIS, "thread-1");
        const dispose = mountWatch(w.ws, t.opts);
        try {
            __setBootStateForTest(ready());
            await settle();
            const afterBind = reads;
            expect(afterBind).toBeGreaterThan(0);

            setChatStatus("busy");
            setChatStatus("error");
            await settle();

            expect(reads).toBe(afterBind + 1);
            const snap = openThread();
            expect(snap.kind).toBe("loaded");
            if (snap.kind === "loaded") expect(snap.thread.title).toBe("Seeded by the failed turn");
        } finally {
            dispose();
        }
    });

    test("only the busy→idle DOWN-edge re-reads, and only with a thread bound", async () => {
        let reads = 0;
        const t = makeOpts({
            getThread: () => {
                reads += 1;
                return okAsync(threadRow());
            },
        });
        // No analysis in scope, so the ready edge binds nothing and the scope stays genuinely unbound.
        const w = reactiveWorkspace(null, null);
        const dispose = mountWatch(w.ws, t.opts);
        try {
            __setBootStateForTest(ready());
            await settle();
            expect(reads).toBe(0);

            // Unbound scope: a finished turn has no row to read, so the edge must issue no query.
            setChatStatus("busy");
            setChatStatus("idle");
            await settle();
            expect(reads).toBe(0);

            w.ws.openSession("thread-1", "/work", ANALYSIS);
            await settle();
            const afterBind = reads;
            expect(afterBind).toBeGreaterThan(0);

            // The rising edge is not a completion — the turn's writes have not happened yet.
            setChatStatus("busy");
            await settle();
            expect(reads).toBe(afterBind);
        } finally {
            dispose();
        }
    });

    test("dropping back out of ready collapses the snapshot rather than showing a stale row", async () => {
        const t = makeOpts({ getThread: () => okAsync(threadRow({ title: "Pathway enrichment" })) });
        const w = reactiveWorkspace(ANALYSIS, "thread-1");
        const dispose = mountWatch(w.ws, t.opts);
        try {
            __setBootStateForTest(ready());
            await settle();
            expect(openThread().kind).toBe("loaded");

            // Pre-`ready` the server cannot read the row, so the rail must fall back to its
            // placeholder rather than keep a previous boot's metadata on screen.
            __setBootStateForTest({ phase: "failed", message: "postgres unreachable" });
            await settle();
            expect(openThread().kind).toBe("unresolved");
        } finally {
            dispose();
        }
    });
});

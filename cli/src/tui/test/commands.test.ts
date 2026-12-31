import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUIDv7 } from "bun";
import { err, errAsync, ok, okAsync, ResultAsync } from "neverthrow";
import { z } from "zod";

import { __setReleaseTrustJsonForTest } from "../../modules/prov/verify_file.ts";

import { GLYPHS } from "../../lib/design_system.ts";
import { __setClipboardWriterForTest } from "../../lib/clipboard.ts";
import { __setAgentModelsForTest, __setBootStateForTest } from "../hooks/boot.ts";
import { __resetNoticesForTest, currentNotice } from "../hooks/notice.ts";
import {
    commands,
    commitResumePausedWork,
    pausedWorkLabel,
    deleteAnalysisWith,
    exportProvenanceToFile,
    modelStatusLines,
    openAnalysis,
    pathsToProbe,
    verifyExportedProvenance,
    type AnalysisDeleteOpts,
    type CommandId,
    type SessionOpts,
} from "../commands.tsx";
import type { PausedWork, ResumedWork } from "../../api/paused_work.ts";
import { buildAnalysis, buildWorkspace } from "../../test_support/builders.ts";
import { logServiceFixture, writeBundleDir } from "../../test_support/bundle_dir.ts";
import { writeLegacyExport } from "../../test_support/legacy_export.ts";
import { sessionOptsDouble, sessionScopeDouble } from "../../test_support/session_doubles.ts";
import { asStr256 } from "../../lib/types.ts";
import { DEFAULT_CLIENT_OPTS, type ClientOpts } from "../../client/api.ts";
import type { Workspace } from "../contexts/workspace.ts";
import type { Notice } from "../theme.ts";
import type { ClientError } from "../../client/api.ts";
import type { DeleteAnalysisResponse, WorkspaceDisposalMode } from "../../api/analyses.ts";
import type { ApiError } from "../../api/common.ts";
import type { ItemView } from "../../api/sources.ts";
import type { Analysis } from "../../types/analysis.ts";
import { present } from "../../lib/present.ts";
import { parsedJson } from "../../test_support/json.ts";
import { requestBodyText } from "../../test_support/request_body.ts";

// modelStatusLines reads the module-level boot + agentModels stores, so each test seeds them via the
// test hooks and the reset below keeps one test's seed from bleeding into the next (the same pairing
// sidebar.render.test.tsx uses for the rail's MODELS section).
afterEach(() => {
    __setAgentModelsForTest({ current: { conversation: "", sandbox: "", observer: "" }, efforts: null, pending: new Map() });
    __setBootStateForTest({ phase: "idle" });
});

describe("modelStatusLines", () => {
    test("before boot reaches ready it mirrors the rail's placeholder", () => {
        expect(modelStatusLines()).toEqual(["models: runtime not ready"]);
    });

    test("a failed boot surfaces its actionable message", () => {
        __setBootStateForTest({ phase: "failed", message: "proxy unreachable — run inflexa up" });
        const [line] = modelStatusLines();
        expect(line).toContain("boot failed");
        expect(line).toContain("proxy unreachable — run inflexa up");
    });

    test("ready: spells out the cliproxy connection and each agent's live model and effort", () => {
        __setBootStateForTest({ phase: "ready", model: "claude-opus-4-8", connection: { provider: "anthropic", mode: "cliproxy" } });
        __setAgentModelsForTest({
            current: { conversation: "claude-opus-4-8", sandbox: "claude-sonnet-4-5", observer: "claude-haiku-5-5" },
            efforts: { conversation: "high", sandbox: "medium", observer: "low" },
            pending: new Map(),
        });
        const lines = modelStatusLines();
        expect(lines[0]).toContain("anthropic");
        expect(lines[0]).toContain("cliproxy (managed local proxy)");
        expect(lines[1]).toBe(`chat model: claude-opus-4-8 ${GLYPHS.middot} high`);
        expect(lines[2]).toBe(`sandbox model: claude-sonnet-4-5 ${GLYPHS.middot} medium`);
    });

    test("ready: a direct connection glosses the user-configured endpoint", () => {
        __setBootStateForTest({ phase: "ready", model: "deepseek-chat", connection: { provider: "deepseek", mode: "direct" } });
        __setAgentModelsForTest({
            current: { conversation: "deepseek-chat", sandbox: "deepseek-reasoner", observer: "claude-haiku-5-5" },
            efforts: null,
            pending: new Map(),
        });
        expect(modelStatusLines()[0]).toContain("direct (user-configured endpoint)");
    });

    test("a scheduled switch renders as current → pending on the agent's line", () => {
        __setBootStateForTest({ phase: "ready", model: "claude-opus-4-8", connection: { provider: "anthropic", mode: "cliproxy" } });
        __setAgentModelsForTest({
            current: { conversation: "claude-opus-4-8", sandbox: "claude-sonnet-4-5", observer: "claude-haiku-5-5" },
            efforts: null,
            pending: new Map([["sandbox", { model: "claude-haiku-4-5", effort: "low" }]]),
        });
        expect(modelStatusLines()[2]).toContain(`claude-sonnet-4-5 ${GLYPHS.arrowRight} claude-haiku-4-5 ${GLYPHS.middot} low (pending)`);
    });

    test("an agent whose model the switch has not installed yet renders the em-dash placeholder", () => {
        __setBootStateForTest({ phase: "ready", model: "claude-opus-4-8", connection: { provider: "anthropic", mode: "cliproxy" } });
        expect(modelStatusLines()[1]).toBe(`chat model: ${GLYPHS.emDash}`);
    });
});

// The session commands read the module-level boot store and the workspace scope. Thread metadata lives
// only in Postgres, so before `ready` there is nothing to list, retitle, remove, or restore; rename and
// delete additionally need a bound thread to act on, while restore acts on one the user picks. These
// drive the registry's own `enabled` predicates rather than a hand-rolled copy, so a re-wired gate
// fails here.
describe("session command gating", () => {
    // Only `id`/`name` are load-bearing (the predicates read the scope, not the row).
    const ANALYSIS = buildAnalysis();

    /** A scope carrying the two fields the session predicates read. */
    function scope(analysis: Analysis | null, sessionId: string | null): Workspace {
        return buildWorkspace({ analysis, sessionId });
    }

    /**
     * A command's availability under `ws`. `undefined` when the id is missing OR the command declares no
     * gate at all — both are registry regressions this suite must not read as "enabled", so the callers
     * assert against `true`/`false` rather than truthiness.
     */
    function enabledOf(id: CommandId, ws: Workspace): boolean | undefined {
        return commands.find((c) => c.id === id)?.enabled?.(ws);
    }

    const BOUND = scope(ANALYSIS, "thread-bound-1");

    test("multi-session management commands are removed from the palette", () => {
        for (const removed of ["session.new", "session.switch", "session.rename", "session.delete", "session.restore", "session.purge"]) {
            expect(commands.find((c) => c.id === removed)).toBeUndefined();
        }
    });

    test("report session commands are gated on an open analysis and a ready boot", () => {
        for (const phase of [{ phase: "idle" }, { phase: "booting" }, { phase: "failed", message: "postgres unreachable" }] as const) {
            __setBootStateForTest(phase);
            expect(enabledOf("session.report-switch", BOUND)).toBe(false);
            expect(enabledOf("session.open-report-page", BOUND)).toBe(false);
        }
        __setBootStateForTest({ phase: "ready", model: "claude-opus-4-8", connection: { provider: "anthropic", mode: "cliproxy" } });
        expect(enabledOf("session.report-switch", BOUND)).toBe(true);
        expect(enabledOf("session.open-report-page", BOUND)).toBe(true);
        expect(enabledOf("session.report-switch", scope(null, "thread-bound-1"))).toBe(false);
        expect(enabledOf("session.open-report-page", scope(null, "thread-bound-1"))).toBe(false);
    });

    test("view.usage is in the View category and enabled whenever an analysis is open", () => {
        const usage = present(commands.find((c) => c.id === "view.usage"));
        expect(usage.category).toBe("View");
        expect(enabledOf("view.usage", scope(ANALYSIS, null))).toBe(true);
        expect(enabledOf("view.usage", scope(null, null))).toBe(false);
    });

    // The copy is the one session command with no boot gate. Every sibling reads Postgres; this reads the
    // id the scope already holds, so gating it on a runtime would refuse an act that needs none — and the
    // id is most wanted exactly when something else is wrong with the harness.
    test("copying the session id needs a bound thread and nothing else", () => {
        for (const phase of [{ phase: "idle" }, { phase: "booting" }, { phase: "failed", message: "postgres unreachable" }] as const) {
            __setBootStateForTest(phase);
            expect(enabledOf("session.copy-id", BOUND)).toBe(true);
        }
        __setBootStateForTest({ phase: "ready", model: "claude-opus-4-8", connection: { provider: "anthropic", mode: "cliproxy" } });
        expect(enabledOf("session.copy-id", scope(ANALYSIS, null))).toBe(false);
        // The id belongs to the session, not to the analysis, so an unbound analysis is no obstacle.
        expect(enabledOf("session.copy-id", scope(null, "thread-bound-1"))).toBe(true);
    });

    test("the copy hands over the FULL id and confirms it in the chip's own words", async () => {
        const copied: string[] = [];
        const restore = __setClipboardWriterForTest((text) => {
            copied.push(text);
            return Promise.resolve(ok(undefined));
        });
        try {
            const cmd = present(commands.find((c) => c.id === "session.copy-id"));
            expect(cmd.category).toBe("Session");
            expect(cmd.title).toBe("Copy session id");

            await cmd.run(scope(ANALYSIS, "01988cdd-7f00-7abc-8def-0123456789ab"));

            expect(copied).toEqual(["01988cdd-7f00-7abc-8def-0123456789ab"]);
            expect(currentNotice()?.text).toBe("Copied to clipboard");
        } finally {
            restore();
            __resetNoticesForTest();
        }
    });

    test("a copy that the native clipboard tool did not set shows no confirmation", async () => {
        const restore = __setClipboardWriterForTest(() => Promise.resolve(err({ type: "native_copy_failed" })));
        try {
            await present(commands.find((c) => c.id === "session.copy-id")).run(scope(ANALYSIS, "01988cdd-7f00-7abc-8def-0123456789ab"));
            expect(currentNotice()).toBeNull();
        } finally {
            restore();
            __resetNoticesForTest();
        }
    });
});

describe("openAnalysis", () => {
    const ANALYSIS = buildAnalysis();

    function makeOpts(over: Partial<SessionOpts> = {}): { opts: SessionOpts; notices: Notice[] } {
        return sessionOptsDouble(over);
    }

    test("two rapid opens: the one STARTED last wins, even when the older resolution lands last", async () => {
        const OTHER = buildAnalysis({ id: "a2", name: asStr256("Bravo") });
        let releaseSlow!: () => void;
        const gate = new Promise<void>((r) => {
            releaseSlow = r;
        });
        const slow = makeOpts({ resolveThreadId: async () => gate.then(() => "thread-alpha") });
        const fast = makeOpts({ resolveThreadId: () => Promise.resolve("thread-bravo") });
        const w = sessionScopeDouble(ANALYSIS, null);

        const stale = openAnalysis(w.ws, ANALYSIS, slow.opts);
        await openAnalysis(w.ws, OTHER, fast.opts);

        releaseSlow();
        await stale;

        expect(w.opened).toEqual([{ threadId: "thread-bravo", analysisId: OTHER.id }]);
    });
});

// The panel's restore affordance is exposed BOTH ways — a chord and a palette command — mirroring how
// the sidebar toggle is. A user who dismissed the panel and does not recall the chord needs the
// palette entry, which is precisely why it is restore-only rather than a second toggle: a toggle
// there could hide the panel a second time and read as the command having done nothing.
describe("activity-panel palette command", () => {
    test("restore is reachable from the palette, in the View category", () => {
        const cmd = commands.find((c) => c.id === "view.activity-panel");
        expect(cmd).toBeDefined();
        expect(present(cmd).category).toBe("View");
        // Discoverable by what a user would actually type after losing the panel.
        expect(`${present(cmd).title} ${present(present(cmd).description)}`.toLowerCase()).toContain("activity panel");
    });

    test("the command is restore-only, not a second toggle", () => {
        const cmd = present(commands.find((c) => c.id === "view.activity-panel"));
        // Behaviour is asserted in activity_panel.test.ts, where an active run can be seeded; what matters
        // here is that the palette entry calls the restore, never the toggle — a toggle in the palette
        // could hide the panel a second time and read as the command having done nothing.
        expect(cmd.run.toString()).toContain("restoreActivityPanel");
    });
});

// The export runs in the server (its on-disk ordering is pinned by `modules/prov/test/export.test.ts`). The
// palette maps the answer of the route to its notice, and to the boolean that the delete ladder reads.
describe("palette provenance export", () => {
    const ANALYSIS = buildAnalysis();

    beforeEach(() => __resetNoticesForTest());
    afterEach(() => __resetNoticesForTest());

    /** A client whose server answers each request with `status` and `body`, recording the URL and the JSON body of each request. */
    function answering(status: number, body: unknown, seen: { url: string; body: unknown }[]): ClientOpts {
        return {
            discover: () => okAsync({ baseUrl: "http://server.test", token: "t" }),
            fetch: (url, init) =>
                Promise.try(() => {
                    seen.push({ url, body: parsedJson(requestBodyText(init), z.json()) });
                    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
                }),
        };
    }

    test("a refused export resolves false and notifies the cause that the server names", async () => {
        const opts = answering(500, { error: "internal_error", message: "Signing failed (keypair_race_lost) — provenance is never exported unsigned." }, []);

        // The delete flow reads this to caveat its own outcome notice, so an unwritten export must never
        // report success back to a caller exporting on the user's behalf.
        expect(await exportProvenanceToFile(ANALYSIS, "json", opts)).toBe(false);
        expect(currentNotice()?.kind).toBe("error");
        expect(currentNotice()?.text).toContain("never exported unsigned");
    });

    test("a landed export sends the PROV format of the route and notifies the path", async () => {
        const seen: { url: string; body: unknown }[] = [];

        expect(await exportProvenanceToFile(ANALYSIS, "provn", answering(200, { path: "/w/provenance.provn" }, seen))).toBe(true);
        expect(seen).toEqual([{ url: "http://server.test/api/v1/analyses/a1/provenance/export", body: { format: "prov-n" } }]);
        expect(currentNotice()).toEqual({ kind: "info", text: "Wrote provn provenance to /w/provenance.provn" });
    });
});

describe("palette provenance export verification", () => {
    const ANALYSIS = buildAnalysis();
    const tempDirs: string[] = [];
    let shown: string[] | null = null;
    const showVerdict = (lines: string[]): void => {
        shown = lines;
    };

    beforeEach(() => {
        shown = null;
        __resetNoticesForTest();
    });
    afterEach(() => {
        __setReleaseTrustJsonForTest(null);
        __resetNoticesForTest();
        for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    });

    function makeTempDir(): string {
        const dir = join(tmpdir(), `tui-verify-export-${randomUUIDv7()}`);
        mkdirSync(dir, { recursive: true });
        tempDirs.push(dir);
        return dir;
    }

    function resolvingTo(entry: { path: string | null; degraded: boolean }): ClientOpts {
        return {
            discover: () => okAsync({ baseUrl: "http://server.test", token: "t" }),
            fetch: () =>
                Promise.resolve(
                    new Response(JSON.stringify({ entries: [entry] }), {
                        status: 200,
                        headers: { "Content-Type": "application/json" },
                    }),
                ),
        };
    }

    test("missing exported provenance.json warns the user to export first, and unresolved path displays error", async () => {
        await verifyExportedProvenance(ANALYSIS, showVerdict, resolvingTo({ path: "/tmp/provenance.json", degraded: true }));
        expect(currentNotice()).toEqual({ kind: "warn", text: "No exported provenance.json found. Export provenance first." });

        await verifyExportedProvenance(ANALYSIS, showVerdict, resolvingTo({ path: null, degraded: false }));
        expect(currentNotice()).toEqual({ kind: "error", text: "Could not resolve this analysis's output directory." });

        const failingClient: ClientOpts = {
            discover: () => okAsync({ baseUrl: "http://server.test", token: "t" }),
            fetch: () => Promise.resolve(new Response('{"error":"internal_error","message":"down"}', { status: 500 })),
        };
        await verifyExportedProvenance(ANALYSIS, showVerdict, failingClient);
        expect(currentNotice()).toEqual({ kind: "error", text: "Could not resolve this analysis's output directory." });
    });

    test("missing .sig.json sidecar displays a warning notice", async () => {
        const dir = makeTempDir();
        const provPath = join(dir, "provenance.json");
        writeFileSync(provPath, '{"entity":{}}');
        await verifyExportedProvenance(ANALYSIS, showVerdict, resolvingTo({ path: provPath, degraded: false }));
        expect(currentNotice()).toEqual({ kind: "warn", text: "No .sig.json attestation found. The export may be unsigned." });
    });

    test("valid legacy .sig.json shows the honest legacy verdict", async () => {
        const dir = makeTempDir();
        const { provPath } = await writeLegacyExport(dir);
        await verifyExportedProvenance(ANALYSIS, showVerdict, resolvingTo({ path: provPath, degraded: false }));
        expect(shown?.[0]).toStartWith("Cannot confirm. Integrity only, legacy format, key not bound.");
        expect(shown?.join("\n")).not.toContain("Trust:");
    });

    test("tampered legacy export and damaged .sig.json show their reasons", async () => {
        const dir = makeTempDir();
        const { provPath, sigPath } = await writeLegacyExport(dir);
        writeFileSync(provPath, '{"entity":{"tampered":true}}');
        await verifyExportedProvenance(ANALYSIS, showVerdict, resolvingTo({ path: provPath, degraded: false }));
        expect(shown?.join("\n")).toContain("LEGACY_DIFFERS");

        writeFileSync(sigPath, "{not valid json");
        await verifyExportedProvenance(ANALYSIS, showVerdict, resolvingTo({ path: provPath, degraded: false }));
        expect(shown?.join("\n")).toContain("FILE_UNREADABLE");
    });

    test("proof bundle reports no-trust as warn, shows a confirmed bundle after its trust source, and reports a corrupt ZIP as error", async () => {
        const dir = makeTempDir();
        const bundleDir = join(dir, "bundle");
        writeBundleDir(bundleDir, logServiceFixture.files);

        await verifyExportedProvenance(ANALYSIS, showVerdict, resolvingTo({ path: bundleDir, degraded: false }));
        expect(currentNotice()).toEqual({ kind: "warn", text: "Cannot confirm. This release has no trust file yet." });

        __setReleaseTrustJsonForTest(JSON.stringify(logServiceFixture.trust));
        await verifyExportedProvenance(ANALYSIS, showVerdict, resolvingTo({ path: bundleDir, degraded: false }));
        expect(shown?.slice(0, 2)).toEqual(["Trust: of this release.", "Confirmed. No receipt was compared."]);
        expect(shown?.at(-1)).toStartWith("Limit: without a receipt");

        const badZip = join(dir, "corrupt.zip");
        writeFileSync(badZip, "PK\u0003\u0004 not a zip");
        await verifyExportedProvenance(ANALYSIS, showVerdict, resolvingTo({ path: badZip, degraded: false }));
        expect(currentNotice()?.kind).toBe("error");
        expect(currentNotice()?.text).toContain("Could not read bundle archive");
    });
});

// The ordered delete runs in the server (`DELETE {A}`), and `server/routes/test/analyses.test.ts` asserts its
// order. The client half is the request, the outcome notice, and the landing, and these cases assert that.
describe("analysis delete (client)", () => {
    const ANALYSIS = buildAnalysis();
    const SURVIVOR = buildAnalysis({ id: "a2", name: asStr256("Beta"), slug: "beta" });
    const ARCHIVE_PATH = "/work/.inflexa/analyses_archived/alpha";

    /** A server error body, as the client gives it. */
    function httpError(status: number, error: ApiError["error"], message: string): ClientError {
        return { type: "http", status, body: { error, message } };
    }

    function flow(out: { response?: DeleteAnalysisResponse; error?: ClientError; next?: Analysis | null } = {}): {
        opts: AnalysisDeleteOpts;
        requests: { analysisId: string; workspace: WorkspaceDisposalMode; folder?: "lost" }[];
        landed: string[];
        notices: Notice[];
    } {
        const requests: { analysisId: string; workspace: WorkspaceDisposalMode; folder?: "lost" }[] = [];
        const landed: string[] = [];
        const notices: Notice[] = [];
        const opts: AnalysisDeleteOpts = {
            deleteAnalysis: (analysisId, workspace, folder) => {
                requests.push(folder === undefined ? { analysisId, workspace } : { analysisId, workspace, folder });
                return out.error && folder === undefined
                    ? errAsync(out.error)
                    : okAsync(out.response ?? { deleted: true, workspace: { kind: "archived", path: ARCHIVE_PATH }, export: "written" });
            },
            nextAnalysis: () => Promise.resolve(out.next === undefined ? SURVIVOR : out.next),
            openAnalysis: (_ws, a) => {
                landed.push(a.id);
                return Promise.resolve();
            },
            notify: (n) => {
                notices.push(n);
            },
            slowAfterMs: 60_000,
        };
        return { opts, requests, landed, notices };
    }

    /** A scope stand-in recording only the quit the landing falls back to. */
    function scope(): { ws: Workspace; quits: () => number } {
        let quits = 0;
        const ws = buildWorkspace({
            analysis: ANALYSIS,
            quit: () => {
                quits += 1;
                return Promise.resolve();
            },
        });
        return { ws, quits: () => quits };
    }

    test("keeping the files: one `keep` delete, the archive path in the notice, then the landing", async () => {
        const f = flow();
        const w = scope();

        await deleteAnalysisWith(w.ws, ANALYSIS, "archive", f.opts);

        expect(f.requests).toEqual([{ analysisId: ANALYSIS.id, workspace: "keep" }]);
        expect(f.notices.at(-1)?.kind).toBe("info");
        expect(f.notices.at(-1)?.text).toContain(ARCHIVE_PATH);
        expect(f.landed).toEqual([SURVIVOR.id]);
    });

    test("deleting the files with no analysis left quits", async () => {
        const f = flow({ response: { deleted: true, workspace: { kind: "deleted", path: "/work/.inflexa/analyses/alpha" }, export: "none" }, next: null });
        const w = scope();

        await deleteAnalysisWith(w.ws, ANALYSIS, "delete", f.opts);

        expect(f.requests).toEqual([{ analysisId: ANALYSIS.id, workspace: "delete" }]);
        expect(f.notices.at(-1)?.text).toContain("files deleted");
        expect(w.quits()).toBe(1);
    });

    test("a refusal of the server lands nowhere, and its message reaches the user", async () => {
        const f = flow({ error: httpError(409, "busy", "Cannot delete while a run is in flight.") });
        const w = scope();

        await deleteAnalysisWith(w.ws, ANALYSIS, "archive", f.opts);

        expect(f.notices).toEqual([{ kind: "warn", text: "Cannot delete while a run is in flight." }]);
        expect(f.landed).toEqual([]);
        expect(w.quits()).toBe(0);
    });

    test("a failed purge says that nothing was lost, as the server words it", async () => {
        const message = `Could not reclaim this analysis's stored conversations and run history (query_failed at purgeAnalysis) — the analysis was NOT deleted, so nothing was lost. Its files are already at ${ARCHIVE_PATH}. Try the delete again.`;
        const f = flow({ error: httpError(500, "internal_error", message) });

        await deleteAnalysisWith(scope().ws, ANALYSIS, "archive", f.opts);

        expect(f.notices).toEqual([{ kind: "error", text: message }]);
    });

    test("a server whose runtime is not ready gets the harness notice", async () => {
        const f = flow({ error: httpError(503, "unavailable", "The harness runtime is still starting.") });

        await deleteAnalysisWith(scope().ws, ANALYSIS, "archive", f.opts);

        expect(f.notices.at(-1)?.kind).toBe("warn");
        expect(f.notices.at(-1)?.text).toContain("harness is not running");
    });

    test("a history with gaps rides the outcome notice of the delete, with the place of the history", async () => {
        const f = flow({ response: { deleted: true, workspace: { kind: "absent" }, export: "written_with_gaps", exportPath: "/data/alpha-1" } });
        await deleteAnalysisWith(scope().ws, ANALYSIS, "archive", f.opts);
        expect(f.notices).toEqual([
            {
                kind: "warn",
                text: 'Deleted analysis "Alpha" — it had no files on disk, and its provenance is at /data/alpha-1, but its provenance is possibly not complete: the file gaps.txt in it has the reason',
            },
        ]);
    });

    test("a slow delete tells one time that it still works", async () => {
        const f = flow();
        const answer = Promise.withResolvers<undefined>();
        const deleteAnalysis: AnalysisDeleteOpts["deleteAnalysis"] = (...args) =>
            ResultAsync.fromSafePromise(answer.promise).andThen(() => f.opts.deleteAnalysis(...args));
        const notify = (notice: Notice): void => {
            f.notices.push(notice);
            answer.resolve(undefined);
        };
        await deleteAnalysisWith(scope().ws, ANALYSIS, "archive", { ...f.opts, deleteAnalysis, notify, slowAfterMs: 1 });
        expect(f.notices.map(({ text }) => text.slice(0, 22))).toEqual(['Still deleting "Alpha"', 'Deleted analysis "Alph']);
    });

    test("an analysis with no folder on disk says so", async () => {
        const f = flow({ response: { deleted: true, workspace: { kind: "absent" }, export: "none" } });

        await deleteAnalysisWith(scope().ws, ANALYSIS, "archive", f.opts);

        expect(f.notices.at(-1)?.kind).toBe("info");
        expect(f.notices.at(-1)?.text).toContain("no files on disk");
    });

    test("the palette refuses before any confirmation when the harness is not booted", async () => {
        __resetNoticesForTest();
        let dialogs = 0;
        const ws = buildWorkspace({
            analysis: ANALYSIS,
            openDialog: () => {
                dialogs += 1;
            },
        });

        // The boot store is idle in this process, so the command's own gate is what runs — spending the
        // user's name-typing confirmation on a delete the server would refuse is the point of it.
        await present(commands.find((c) => c.id === "analysis.delete")).run(ws);

        expect(dialogs).toBe(0);
        expect(currentNotice()?.kind).toBe("warn");
        expect(currentNotice()?.text).toContain("harness is not running");
        __resetNoticesForTest();
    });
});

// The status view reads what the folder resolves to. It is not an open of the analysis, thus the resolve
// must record no sighting of the anchor folder, as each other read does.
describe("view.status", () => {
    test("resolves the folder of the workspace with no sighting", async () => {
        const bodies: unknown[] = [];
        const discover = spyOn(DEFAULT_CLIENT_OPTS, "discover").mockImplementation(() => okAsync({ baseUrl: "http://server.test", token: "t" }));
        const fetch = spyOn(DEFAULT_CLIENT_OPTS, "fetch").mockImplementation((_url, init) =>
            Promise.try(() => {
                bodies.push(parsedJson(requestBodyText(init), z.json()));
                return new Response(JSON.stringify({ kind: "empty", describe: "no analysis here", cwd: "/work" }), {
                    status: 200,
                    headers: { "Content-Type": "application/json" },
                });
            }),
        );
        let dialogs = 0;
        const ws = buildWorkspace({
            openDialog: () => {
                dialogs += 1;
            },
        });

        try {
            await present(commands.find((c) => c.id === "view.status")).run(ws);
        } finally {
            discover.mockRestore();
            fetch.mockRestore();
        }

        expect(bodies).toEqual([{ cwd: "/work", touch: false }]);
        expect(dialogs).toBe(1);
    });
});

// The busy read before a delete dialog is not an open of the analysis, thus it must record no sighting of the anchor
// folder. A rename changes only the name and moves no folder, thus it reads nothing before its dialog.
describe("the busy read before a delete", () => {
    test("analysis.rename opens its dialog with no read of the server", async () => {
        const urls: string[] = [];
        const discover = spyOn(DEFAULT_CLIENT_OPTS, "discover").mockImplementation(() => okAsync({ baseUrl: "http://server.test", token: "t" }));
        const fetch = spyOn(DEFAULT_CLIENT_OPTS, "fetch").mockImplementation((url) => {
            urls.push(url);
            return Promise.resolve(new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }));
        });
        let dialogs = 0;
        const ws = buildWorkspace({
            analysis: buildAnalysis(),
            openDialog: () => {
                dialogs += 1;
            },
        });

        try {
            await present(commands.find((c) => c.id === "analysis.rename")).run(ws);
        } finally {
            discover.mockRestore();
            fetch.mockRestore();
        }

        expect(urls).toEqual([]);
        expect(dialogs).toBe(1);
    });

    test("analysis.delete reads GET {A} with touch=false", async () => {
        const urls: string[] = [];
        const discover = spyOn(DEFAULT_CLIENT_OPTS, "discover").mockImplementation(() => okAsync({ baseUrl: "http://server.test", token: "t" }));
        const fetch = spyOn(DEFAULT_CLIENT_OPTS, "fetch").mockImplementation((url) => {
            urls.push(url);
            return Promise.resolve(
                new Response(JSON.stringify({ error: "internal_error", message: "down" }), {
                    status: 500,
                    headers: { "Content-Type": "application/json" },
                }),
            );
        });
        __setBootStateForTest({ phase: "ready", model: "claude-opus-4-8", connection: { provider: "anthropic", mode: "cliproxy" } });
        __resetNoticesForTest();
        let dialogs = 0;
        const ws = buildWorkspace({
            analysis: buildAnalysis(),
            openDialog: () => {
                dialogs += 1;
            },
        });

        try {
            await present(commands.find((c) => c.id === "analysis.delete")).run(ws);
        } finally {
            discover.mockRestore();
            fetch.mockRestore();
            __setBootStateForTest({ phase: "idle" });
        }

        expect(urls).toHaveLength(1);
        expect(urls[0]).toContain("/analyses/a1?");
        expect(urls[0]).toContain("&touch=false");
        expect(dialogs).toBe(0);
        __resetNoticesForTest();
    });
});

describe("the palette command that resumes paused work", () => {
    const run: PausedWork = {
        workId: "run-1",
        kind: "run",
        analysisId: "A",
        userId: null,
        waiting: [
            {
                workflowId: "run-1-0",
                state: "paused",
                cause: { kind: "host", reason: "payment_required" },
                attempt: 0,
                userId: null,
                pausedAt: "2026-10-27T10:00:00.000Z",
            },
        ],
    };

    test("each kind of paused work reads by the name that the rail gives it", () => {
        const runs = { kind: "loaded" as const, analysisId: "A", runs: [] };
        expect(pausedWorkLabel({ ...run, kind: "turn", workId: "turn-1" }, runs)).toBe("Chat turn");
        expect(pausedWorkLabel({ ...run, kind: "call", workId: "call-1" }, runs)).toBe("Background call");
        expect(pausedWorkLabel(run, runs)).toBe("Run run1");
    });

    test("a resume names the count of the resumed workflows, and the list is read again", async () => {
        const notices: Notice[] = [];
        const refreshed: string[] = [];
        await commitResumePausedWork("A", run, "Run DE", {
            refresh: (analysisId) => {
                refreshed.push(analysisId);
                return Promise.resolve([]);
            },
            resume: (_analysisId, workId) => okAsync({ workId, workflows: 1 }),
            notify: (n) => notices.push(n),
        });
        expect(notices).toEqual([{ kind: "info", text: "Run DE resumed (1 waiting workflow)." }]);
        expect(refreshed).toEqual(["A"]);
    });

    test("a work that resumed or stopped already reads as no longer paused, and a different failure as an error", async () => {
        const notices: Notice[] = [];
        const opts = { refresh: () => Promise.resolve([]), notify: (n: Notice) => notices.push(n) };
        await commitResumePausedWork("A", run, "Run DE", {
            ...opts,
            resume: () => errAsync<ResumedWork, ClientError>({ type: "http", status: 404, body: { error: "not_found", message: "gone" } }),
        });
        await commitResumePausedWork("A", run, "Run DE", {
            ...opts,
            resume: () => errAsync<ResumedWork, ClientError>({ type: "http", status: 500, body: { error: "internal_error", message: "down" } }),
        });
        expect(notices.map((n) => [n.kind, n.text.split(":")[0]])).toEqual([
            ["info", "Run DE is no longer paused."],
            ["error", "Could not resume Run DE"],
        ]);
    });
});

describe("pathsToProbe", () => {
    const item = (path: string, uncopiedFiles: number): ItemView => ({
        id: path,
        entry: path.slice(1),
        path,
        isDir: true,
        standing: false,
        state: { kind: "ready", stagedFiles: 1, stagedBytes: 1, skippedFiles: uncopiedFiles, refusedFiles: 0, uncopiedFiles },
    });

    test("probes the added paths and the picked items whose last pass did not copy files, and no other kept item", () => {
        const items = [item("/kept", 0), item("/uncopied", 2), item("/dropped", 3), { ...item("/new", 0), state: { kind: "new" as const } }];

        expect(pathsToProbe(["/added"], new Set(["/added", "/kept", "/uncopied", "/new"]), items)).toEqual(["/added", "/uncopied"]);
    });
});

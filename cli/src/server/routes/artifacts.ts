import { queryArtifactPage, queryFileNotes, type AgentSession, type ArtifactPage, type ArtifactPageQuery, type DbError } from "@inflexa-ai/harness";
import type { Querier } from "@inflexa-ai/harness/state/db.js";
import { Hono } from "hono";
import { join } from "node:path";
import type { ResultAsync } from "neverthrow";
import PQueue from "p-queue";
import { z } from "zod";
import { ArtifactRole } from "@inflexa-ai/harness/state/schema.js";

import type {
    ArtifactEntry,
    ArtifactError,
    ArtifactExtensionCount,
    ArtifactList,
    ArtifactSort,
    ResolvedArtifact,
    ResolvedArtifacts,
} from "../../api/artifacts.ts";
import { getLogger } from "../../lib/log.ts";
import { locateWorkspaceReadRoot } from "../../modules/analysis/boundary.ts";
import { fileKindOf, languageOf } from "../../modules/fs/file_kind.ts";
import {
    DEFAULT_AGENT_PATH_OPTS,
    materializeTarget,
    openActionOf,
    readSessionOf,
    resolveAgentPath,
    resolveEntryPath,
    scopedAgentPathOpts,
    type AgentPath,
    type AgentPathOpts,
    type OpenArtifactError,
} from "../../modules/harness/artifact_open.ts";
import type { OpenTarget } from "../../types/session.ts";
import type { ServerBoot } from "../boot.ts";
import { apiError, filterValue, internalError, listEnvelope, parsePage, readBody, requireRuntime, type PoolRuntime, type ServerEnv } from "../http.ts";

const PRES_ID_BODY_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-";

function isPresId(value: string): boolean {
    const body = value.slice("pres-".length);
    return value.startsWith("pres-") && body !== "" && Array.from(body).every((char) => PRES_ID_BODY_CHARS.includes(char));
}

/** The harness mints each presentation id as `pres-` and a hex digest. The id names a file in the workspace, thus nothing else passes. */
const presId = z.string().refine(isPresId, "A presentation id is `pres-` and a digest.");

const openTarget = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("workspace-file"), path: z.string() }),
    z.object({ kind: z.literal("echart"), presId, spec: z.record(z.string(), z.unknown()), dataPath: z.string().optional() }),
    z.object({ kind: z.literal("svg"), presId, markup: z.string() }),
    z.object({ kind: z.literal("unavailable"), reason: z.string() }),
]);

/**
 * The most entries of one resolve that writes files: a chart file, or a private copy of an agent document. A client
 * opens one entry, and the REPL of the dev channel links one card.
 */
const MAX_MATERIALIZED_ENTRIES = 64;

const resolveBody = z
    .object({
        entries: z.array(openTarget).max(1000),
        materialize: z.boolean(),
    })
    .refine((body) => !body.materialize || body.entries.length <= MAX_MATERIALIZED_ENTRIES, {
        message: `A resolve that writes files takes at most ${MAX_MATERIALIZED_ENTRIES} entries.`,
        path: ["entries"],
    });

const sortQuery = z.enum(["path", "recent"] satisfies ArtifactSort[]);

/** The reads of the routes beyond SQLite. A test replaces each one. */
export type ArtifactRoutesOpts = {
    /** One page of the artifact ledger of the analysis, and the count of the rows that the filters select. Postgres. */
    readonly listArtifacts: (pool: Querier, analysisId: string, query: ArtifactPageQuery) => ResultAsync<ArtifactPage, DbError>;
    /** The note of each file of `paths` that has one of its own, by path. Postgres. */
    readonly readNotes: typeof queryFileNotes;
    /** The decision of an agent path: ReadAccess and the previews dir. */
    readonly agentPath: AgentPathOpts;
};

/** The production {@link ArtifactRoutesOpts}. */
export const DEFAULT_ARTIFACT_ROUTES_OPTS: ArtifactRoutesOpts = {
    listArtifacts: queryArtifactPage,
    readNotes: queryFileNotes,
    agentPath: DEFAULT_AGENT_PATH_OPTS,
};

/**
 * The members of the `extension` query value: a list with a comma between the members. The harness compares
 * each member as it is, thus the lower case and the trim happen here, where the input enters. An empty member is
 * dropped, and a value with no member gives no filter.
 */
function parseExtensions(value: string | undefined): string[] {
    if (value === undefined) return [];
    return value
        .split(",")
        .map((member) => member.trim().toLowerCase())
        .filter((member) => member !== "");
}

/** How many entries of one request resolve at one time. Each entry reads the disk, and the body caps the entries at 1000. */
const RESOLVE_WIDTH = 8;

/**
 * The routes under `{A}/artifacts`.
 *
 * `GET /` lists the artifact ledger of the analysis, one page for each request. It needs the harness runtime.
 * `role` (`step_output`, `step_summary`, or `synthesis`), `runId`, `stepId`, `fileType`, `path` (an exact path), `q` (a part of the
 * path), and `extension` (a list with a comma between the members) combine with AND. The response adds `extensionCounts` for the selected rows.
 * The cost of a request grows with the ledger of the one analysis, because the exact `total` reads each
 * filtered row. Each entry gets `absolutePath`: the canonical workspace root, located one time for each
 * request, joined with its relative `path`. It is `null` for each entry when the folder cannot be located. The notes of
 * the page come from one read.
 *
 * `POST /resolve` (draft 2.5) gives the path on disk and the degraded mark of each openable entry of a card.
 * It decides each agent path through ReadAccess of the harness, with the session of the local person
 * (project-view). With `materialize`, it first writes the echart or svg file of each entry into the
 * `presentations/` folder of the workspace, and gives the action of each ready path. The client opens or reveals
 * the path, because the desktop opener runs on the machine of the client. It reads SQLite and the disk only,
 * thus it needs no runtime.
 */
export function artifactRoutes<R extends PoolRuntime>(boot: ServerBoot<R>, opts: ArtifactRoutesOpts = DEFAULT_ARTIFACT_ROUTES_OPTS): Hono<ServerEnv<R>> {
    const routes = new Hono<ServerEnv<R>>();

    routes.get("/", requireRuntime(boot), async (c) => {
        const analysisId = c.req.param("analysisId") ?? "";
        const page = parsePage(c.req.query("page"), c.req.query("perPage"));
        const sort = sortQuery.safeParse(filterValue(c.req.query("sort")) ?? "path");
        if (!sort.success) {
            return apiError(c, "validation_error", "`sort` must be `path` or `recent`.", { fieldErrors: { sort: ["must be path or recent"] } });
        }
        const roleValue = filterValue(c.req.query("role"));
        const role = roleValue === undefined ? undefined : ArtifactRole.safeParse(roleValue);
        if (role !== undefined && !role.success) {
            return apiError(c, "validation_error", "`role` must be `step_output`, `step_summary`, or `synthesis`.", {
                fieldErrors: { role: ["must be step_output, step_summary, or synthesis"] },
            });
        }
        const runId = filterValue(c.req.query("runId"));
        const stepId = filterValue(c.req.query("stepId"));
        const fileType = filterValue(c.req.query("fileType"));
        const q = filterValue(c.req.query("q"));
        const path = filterValue(c.req.query("path"));
        const extensions = parseExtensions(filterValue(c.req.query("extension")));
        const query: ArtifactPageQuery = {
            role: role?.data,
            runId,
            stepId,
            fileType,
            q,
            path,
            sort: sort.data,
            limit: page.perPage,
            offset: page.page * page.perPage,
        };
        // An empty list selects each row, and the key stays absent for it, the same as for any other filter that the request omits.
        if (extensions.length > 0) query.extensions = extensions;
        // One lookup of the root for the request, in parallel with the ledger read. A workspace folder that
        // the server cannot locate is a normal state of the database and the folders, thus it gives `null`
        // paths and not an error.
        const pool = c.get("runtime").reads;
        const pendingList = opts.listArtifacts(pool, analysisId, query);
        const pendingRoot = locateWorkspaceReadRoot(analysisId);
        const listed = await pendingList;
        const root = await pendingRoot;
        if (listed.isErr()) return internalError(c, listed.error, "list the artifacts");
        if (root.isErr()) return internalError(c, root.error, "locate the workspace folder");
        const base = root.value;
        const notes = await opts.readNotes(
            pool,
            analysisId,
            listed.value.entries.map((entry) => entry.path),
            // The outputs of an analysis stay in its own tree, thus no index root holds a copy of them.
            { indexRoots: [], output: null, outputsProtected: false },
        );
        if (notes.isErr()) return internalError(c, notes.error, "read the notes of the artifacts");
        const entries = listed.value.entries.map(({ fileKey: _fileKey, ...entry }): ArtifactEntry => {
            const note = notes.value.get(entry.path);
            return {
                ...entry,
                absolutePath: base === null ? null : join(base.canonical, entry.path),
                kind: fileKindOf(entry.path),
                language: languageOf(entry.path),
                note: note?.title ?? note?.description ?? null,
            };
        });
        const extensionCounts = listed.value.extensionCounts.map((count): ArtifactExtensionCount => ({ ...count }));
        return c.json<ArtifactList>({ ...listEnvelope("artifacts", entries, listed.value.total, page), results: listed.value.results, extensionCounts });
    });

    routes.post("/resolve", async (c) => {
        const body = await readBody(c, resolveBody);
        if (body.isErr()) return body.error;
        const analysisId = c.req.param("analysisId") ?? "";
        const session = readSessionOf(analysisId);
        const scopedOpts = scopedAgentPathOpts(opts.agentPath);
        const queue = new PQueue({ concurrency: RESOLVE_WIDTH });
        const entries = await Promise.all(
            body.value.entries.map((target) => queue.add(() => resolveArtifact(session, analysisId, target, body.value.materialize, scopedOpts))),
        );
        return c.json({ entries } satisfies ResolvedArtifacts);
    });

    return routes;
}

async function resolveArtifact(
    session: AgentSession | null,
    analysisId: string,
    target: OpenTarget,
    materialize: boolean,
    opts: AgentPathOpts,
): Promise<ResolvedArtifact> {
    if (target.kind === "workspace-file") {
        const decided: AgentPath =
            session === null ? { type: "degraded", path: null, reason: "unresolved" } : await resolveAgentPath(session, target.path, materialize, opts);
        return agentPathView(decided, materialize);
    }
    const path = await resolveEntryPath(analysisId, target);
    // An echart or svg file is made on open, thus its absence is no fault.
    const degraded = target.kind === "unavailable";
    if (!materialize) return { kind: target.kind, path, degraded };
    const materialized = await materializeTarget(analysisId, target);
    if (materialized.isErr()) return { kind: target.kind, path, degraded, error: toArtifactError(materialized.error) };
    // The server wrote the file, an `html` or `svg` shell, thus its action follows from its name alone.
    return { kind: target.kind, path: materialized.value, degraded, ...openActionOf(materialized.value, { isFile: true, isFolder: false }) };
}

/** The wire form of a decided agent path. With `materialize`, a ready path carries its action, and a degraded path names why. */
function agentPathView(decided: AgentPath, materialize: boolean): ResolvedArtifact {
    const kind = "workspace-file";
    if (decided.type === "ready")
        return materialize && decided.open !== null
            ? { kind, path: decided.path, degraded: false, ...decided.open }
            : { kind, path: decided.path, degraded: false };
    if (!materialize) return { kind, path: decided.path, degraded: true };
    switch (decided.reason) {
        case "out_of_scope":
            return { kind, path: null, degraded: true, error: { type: "unavailable", reason: "the path is not inside the analysis or its project" } };
        case "not_found":
            return {
                kind,
                path: decided.path,
                degraded: true,
                error: decided.path === null ? { type: "unresolved" } : { type: "missing", path: decided.path },
            };
        case "unresolved":
            return { kind, path: null, degraded: true, error: { type: "unresolved" } };
        default: {
            const exhaustive: never = decided.reason;
            throw new Error(`unhandled degraded reason: ${String(exhaustive)}`);
        }
    }
}

function toArtifactError(e: OpenArtifactError): ArtifactError {
    switch (e.type) {
        case "unresolved":
            return { type: "unresolved" };
        case "missing":
            return { type: "missing", path: e.path };
        case "materialize_failed":
            getLogger("server").error({ err: e.cause }, "could not write a presentation file");
            return { type: "materialize_failed" };
        case "unavailable":
            return { type: "unavailable", reason: e.reason };
        default: {
            const exhaustive: never = e;
            throw new Error(`unhandled artifact error: ${JSON.stringify(exhaustive)}`);
        }
    }
}

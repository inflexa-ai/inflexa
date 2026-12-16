import { dirname, resolve } from "node:path";
import { validatePath } from "@inflexa-ai/harness/tools/lib/path-validation";
import { Hono, type Context } from "hono";
import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import {
    EMBEDDING_API_KEY_HEADER,
    type AgentList,
    type AgentName,
    type AgentView,
    type EmbeddingModelList,
    type MachineSandboxReadiness,
    type MeView,
    type ModelList,
    type OpenFolderBody,
    type OpenFolderResult,
    type PutAgentRequest,
    type PutAgentResponse,
    type ServerSettings,
    type SettingsPatch,
} from "../../api/machine.ts";
import type { SetupStepId } from "../../api/setup.ts";
import {
    AGENT_EFFORTS,
    readConfig,
    readConfigForWrite,
    resolvePostgresConfig,
    resolveRefsDir,
    writeConfig,
    type Config,
    type ConfigError,
} from "../../lib/config.ts";
import { runtimeIds } from "../../lib/container.ts";
import { getProjectSource } from "../../db/primary_query.ts";
import { env, isReservedPostgresPort, reservedPostgresPorts } from "../../lib/env.ts";
import { errnoCode, mkdirResultAsync, pathExistsAsync, statResult, statResultAsync } from "../../lib/fs.ts";
import { getLogger } from "../../lib/log.ts";
import { revealExternal, type OpenExternalError } from "../../lib/open_external.ts";
import { pinnedFolder } from "../../lib/paths.ts";
import { isMember } from "../../lib/types.ts";
import { findAnalysis } from "../../modules/analysis/analysis.ts";
import { classifyRealPath, workspaceReadRoot } from "../../modules/analysis/boundary.ts";
import { locateOrEnsureOutputDir } from "../../modules/analysis/output.ts";
import { SOURCE_CHANNEL } from "../../modules/project/project.ts";
import { checkSourcePath, readProtectedFolders } from "../../modules/staging/rules.ts";
import { describeSourceRule } from "../../api/sources.ts";
import { describeAuthError, loadAuth } from "../../modules/auth/auth.ts";
import { decodeIdTokenClaims } from "../../modules/auth/whoami.ts";
import { checkEndpointHost, type HostRefusal } from "../../lib/model_endpoint.ts";
import { listEmbeddingModels, type EmbeddingModelListError } from "../../modules/embedding/api_models.ts";
import { LOCAL_EMBEDDING_DIMENSIONS } from "../../modules/embedding/local-provider.ts";
import { MODEL_NAME, MODEL_PUBLISHER } from "../../modules/embedding/model_pin.ts";
import { DEFAULT_API_BASE_URL, DEFAULT_API_EMBEDDING_DIMENSIONS } from "../../modules/embedding/resolve.ts";
import {
    currentAgentEfforts,
    currentAgentModels,
    liveModelConnection,
    pendingAgentSelections,
    requestAgentModelChange,
} from "../../modules/harness/agent_switch.ts";
import {
    AGENT_NAMES,
    modelsChosen,
    resolveAgentEfforts,
    resolveHarnessConfig,
    resolveModelConnection,
    sameModelConnection,
    observerFollowsChat,
    savedModelChoice,
    writeAgentSelection,
    type ResolvedModelConnection,
} from "../../modules/harness/config.ts";
import { conventionalSmallModel } from "../../modules/proxy/models.ts";
import { describeBootError, electAutoModel, type HarnessBootError } from "../../modules/harness/runtime.ts";
import {
    contextWarning,
    listConnectionModels,
    modelListOf,
    probeContextWindow,
    validateModelSelection,
    type ContextWindow,
    type ListedModel,
    type ListModelsError,
} from "../../modules/harness/model_listing.ts";
import { postgresSettings } from "../../modules/infra/postgres.ts";
import { explicitPostgresFields, listSetupModels } from "../../modules/infra/setup.ts";
import { CONTAINER_ENV_VALUE_ERROR, isContainerEnvValue } from "../../modules/infra/setup_answers.ts";
import type { ModelAccess } from "../../modules/proxy/models.ts";
import { apiError, holdConnection, internalError, readBody, type ServerEnv } from "../http.ts";
import type { ServerBoot } from "../boot.ts";
import type { ServerLifecycle } from "../lifecycle.ts";
import { SETUP_RUN_CONFLICT, type SetupService } from "../setup.ts";
import { readMachineSandboxReadiness } from "../sandbox_gate.ts";

/** The upper bound of the model probe of an embedding endpoint. A hung endpoint must not hold the request. */
const EMBEDDING_MODELS_TIMEOUT_MS = 10_000;

/** The connection reads and writes of the machine routes. Tests replace each one. */
export type MachineRouteOpts = {
    readonly listModels: () => Promise<Result<ListedModel[], ListModelsError>>;
    /** The listing in the phase `setup_required`. Real: {@link listSetupModels}. */
    readonly listSetupModels: (startProxy: () => Promise<Result<void, string>>) => Promise<Result<ListedModel[], ListModelsError>>;
    readonly validateModel: (model: string) => Promise<ModelAccess>;
    readonly probeContextWindow: (model: string) => Promise<ContextWindow>;
    /** The model that an Auto agent runs now. Real: {@link electAutoModel}. */
    readonly electModel: () => Promise<Result<string, HarnessBootError>>;
    readonly listEmbeddingModels: (baseUrl: string, apiKey: string, signal: AbortSignal) => Promise<Result<string[], EmbeddingModelListError>>;
    /** Why the host of a base URL of the client is refused, or ok. Real: {@link checkEndpointHost}. */
    readonly checkHost: (baseURL: string) => Promise<Result<void, HostRefusal>>;
    readonly sandboxReadiness: () => Promise<MachineSandboxReadiness>;
    /** Show a folder in the file manager, and run nothing. Real: {@link revealExternal}. */
    readonly reveal: (item: string, pinned: string) => Result<void, OpenExternalError>;
};

/** The production {@link MachineRouteOpts}. */
export const DEFAULT_MACHINE_ROUTE_OPTS: MachineRouteOpts = {
    listModels: () => listConnectionModels(),
    listSetupModels: (startProxy) => listSetupModels(startProxy),
    validateModel: (model) => validateModelSelection(model),
    probeContextWindow: (model) => probeContextWindow(model),
    electModel: () => electAutoModel(),
    listEmbeddingModels,
    checkHost: (baseURL) => checkEndpointHost(baseURL),
    sandboxReadiness: () => readMachineSandboxReadiness(),
    reveal: revealExternal,
};

const putAgentBody = z.object({
    model: z.string().trim().min(1).nullable(),
    effort: z.enum(AGENT_EFFORTS),
}) satisfies z.ZodType<PutAgentRequest>;

const patchSettingsBody = z
    .object({
        telemetry: z.boolean(),
        runtime: z.enum(runtimeIds).nullable(),
        postgres: z.object({
            host: z.string().trim().min(1),
            port: z
                .number()
                .int()
                .min(1)
                .max(65535)
                // `config.json` is shared by both build channels, and a reserved channel default would be dropped at
                // read time, thus it is refused here with the reason. The default of this channel passes: a client
                // sends the resolved connection back, and the write drops that port (`explicitPostgresFields`).
                .refine(
                    (port) => port === env.postgresPort || !isReservedPostgresPort(port),
                    `A reserved default port (${reservedPostgresPorts.join(", ")}) cannot be pinned in config.json.`,
                ),
            database: z.string().trim().min(1).refine(isContainerEnvValue, CONTAINER_ENV_VALUE_ERROR),
            user: z.string().trim().min(1).refine(isContainerEnvValue, CONTAINER_ENV_VALUE_ERROR),
            password: z.string().min(1).refine(isContainerEnvValue, CONTAINER_ENV_VALUE_ERROR).optional(),
        }),
        embedding: z.discriminatedUnion("mode", [
            z.object({ mode: z.literal("off") }),
            z.object({ mode: z.literal("local"), modelPath: z.string().min(1), dimensions: z.number().int().positive().optional() }),
            z.object({
                mode: z.literal("api-key"),
                apiKey: z.string().min(1).optional(),
                baseURL: z.string().min(1).optional(),
                model: z.string().min(1).optional(),
                dimensions: z.number().int().positive().optional(),
            }),
        ]),
    })
    .partial();

/** The known folders of `POST /open-directory`. The body names a target, never a path that the server opens outside a jail. */
const openFolderBody = z.discriminatedUnion("target", [
    z.object({ target: z.literal("data_dir") }),
    z.object({ target: z.literal("output_dir"), analysisId: z.string().min(1) }),
    z.object({ target: z.literal("workspace"), analysisId: z.string().min(1), path: z.string() }),
    z.object({ target: z.literal("source"), projectId: z.string().min(1), sourceId: z.string().min(1) }),
    z.object({ target: z.literal("logs_dir") }),
    z.object({ target: z.literal("reference_store") }),
    z.object({ target: z.literal("package_store") }),
]) satisfies z.ZodType<OpenFolderBody>;

/** The `stat` codes that mean the resolved candidate is absent: no entry, a part of the path is not a folder, or the links loop. */
const ABSENT_STAT_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR", "ELOOP"]);

/** The setup steps before `models`. The proxy can list models only when each one is complete. */
const STEPS_BEFORE_MODELS: ReadonlySet<SetupStepId> = new Set(["terminal_setup", "engine", "postgres", "connection"]);

/**
 * The 409 `conflict` of a change to `setting` while a boot runs or an `inflexa setup` run writes the settings, or `null`.
 * A boot reads a setting at one of its steps, thus a change during the boot would not reach the boot, or would split it. A boot can start during
 * an await, thus a route reads this after its own awaits, just before the write.
 */
function bootConflict(c: Context, boot: Pick<ServerBoot<unknown>, "state">, setup: Pick<SetupService, "setupRun">, setting: string): Response | null {
    if (setup.setupRun() !== null) return apiError(c, "conflict", SETUP_RUN_CONFLICT);
    if (boot.state().phase !== "starting") return null;
    return apiError(c, "conflict", `${setting} cannot change while the server boots. Try again when the boot ends.`);
}

/**
 * The routes of the machine (draft 2.1 and 2.6) that are not the package store: the signed-in account, the
 * models and the efforts of the agents, the models of the connection, the server keys of the config, the sandbox
 * readiness of the machine (`GET /sandbox`), and the open of a known folder in the file manager (`POST /open-directory`).
 * None of them needs the runtime: a model switch with no runtime applies at the next boot.
 */
export function machineRoutes(
    boot: Pick<ServerBoot<unknown>, "start" | "state">,
    setup: Pick<SetupService, "busy" | "setupRun" | "startProxy">,
    lifecycle: Pick<ServerLifecycle, "stopping">,
    opts: MachineRouteOpts = DEFAULT_MACHINE_ROUTE_OPTS,
): Hono<ServerEnv> {
    const routes = new Hono<ServerEnv>();

    /**
     * Start a boot attempt when a save ends the setup step `models`. A save before the last one starts none: the
     * attempt sets `starting`, and the choice of the next agent would get 409.
     */
    function startBootAfterLastChoice(): void {
        const state = boot.state();
        if (state.phase === "setup_required" && state.missing.includes("models") && modelsChosen()) void boot.start();
    }

    /** True while the setup waits for the models, or for a step after them: only then a listing can start the proxy. */
    function setupListsModels(): boolean {
        const state = boot.state();
        return state.phase === "setup_required" && !state.missing.some((step) => STEPS_BEFORE_MODELS.has(step)) && lifecycle.stopping() === null;
    }

    routes.get("/me", (c) =>
        c.json(
            loadAuth().match(
                (auth): MeView => {
                    const claims = decodeIdTokenClaims(auth.idToken);
                    return {
                        signedIn: true,
                        name: claims?.name || undefined,
                        email: claims?.email || undefined,
                        picture: claims?.picture,
                        subject: claims?.sub || undefined,
                        claimsDecoded: claims !== null,
                        expiresAt: new Date(auth.expiresAt).toISOString(),
                    };
                },
                (error): MeView => ({ signedIn: false, error: describeAuthError(error) }),
            ),
        ),
    );

    routes.get("/agents", (c) => {
        const body: AgentList = { agents: AGENT_NAMES.map(agentView), auto: resolveModelConnection().mode === "cliproxy" };
        return c.json(body);
    });

    routes.put("/agents/:role", async (c) => {
        holdConnection(c);
        const role = c.req.param("role");
        if (!isAgentName(role)) return apiError(c, "not_found", `No agent role "${role}". The roles are ${AGENT_NAMES.join(", ")}.`);
        const body = await readBody(c, putAgentBody);
        if (body.isErr()) return body.error;
        const choice = body.value;
        const connection = resolveModelConnection();
        if (choice.model === null && connection.mode === "direct") {
            const message = "A direct connection has no Auto. Select a model of the endpoint.";
            return apiError(c, "validation_error", message, { formErrors: [], fieldErrors: { model: [message] } });
        }
        const observerAuto = async (): Promise<string> => {
            const small = conventionalSmallModel(connection.provider);
            const chatModel = currentAgentModels().conversation;
            if (small === null) return chatModel;
            if ((await opts.validateModel(small)) !== "not_found") return small;
            getLogger("server").warn(
                { observerModel: small, chatModel },
                "the proxy does not serve the small model of the provider, thus the observer runs the chat model",
            );
            return chatModel;
        };
        // A runtime keeps the connection of its boot. After a change of the connection, the choice waits for the next boot.
        const applies = (): boolean => {
            const live = liveModelConnection();
            return live !== null && sameModelConnection(live, connection);
        };
        // Only a live runtime needs the id of the elected model. Before that, the boot elects it.
        let model = choice.model;
        if (model === null && applies()) {
            const elected =
                role === "observer"
                    ? ok(await observerAuto())
                    : (await opts.electModel()).mapErr((error) => `The proxy gives no model for Auto. ${describeBootError(error)}`);
            if (elected.isErr()) return apiError(c, "unavailable", elected.error);
            model = elected.value;
        }
        // The minimum window comes from the hard cap of the conversation agent, thus only the chat model is probed.
        const [access, window] = await Promise.all([
            choice.model === null ? Promise.resolve<ModelAccess>("inconclusive") : opts.validateModel(choice.model),
            role === "conversation" && choice.model !== null ? opts.probeContextWindow(choice.model) : Promise.resolve<ContextWindow>({ type: "not_probed" }),
        ]);
        // Only a definite `not_found` refuses. An inconclusive check accepts, because a flaky or absent
        // validation route must never take the switch away.
        if (access === "not_found" && choice.model !== null) {
            return apiError(c, "validation_error", `This account cannot serve ${choice.model}. Pick another model, or check your credential.`, {
                fieldErrors: { model: ["not served"] },
            });
        }
        const booting = bootConflict(c, boot, setup, "The model of an agent");
        if (booting !== null) return booting;
        // The checks above ran on `connection`, and a connection change can end during them.
        if (!sameModelConnection(resolveModelConnection(), connection)) {
            return apiError(c, "conflict", "The model connection changed during the check of the model. Select the model again.");
        }
        // A boot can end during the checks above, thus the route reads the runtime again.
        const live = applies();
        if (live && model === null) return apiError(c, "conflict", "The server became ready during the check. Select Auto again.");
        // The config is the durable truth, thus a failed write stops before a runtime change that it would disagree with.
        return writeAgentSelection(role, choice).match(
            () => {
                const status = model === null || !live ? "scheduled" : requestAgentModelChange(role, { model, effort: choice.effort }).status;
                // The config after the write, thus a save of the observer during the checks above stays its own.
                if (role === "conversation" && model !== null && live && observerFollowsChat(resolveModelConnection())) {
                    requestAgentModelChange("observer", { model, effort: resolveAgentEfforts().observer });
                }
                startBootAfterLastChoice();
                const response: PutAgentResponse = {
                    agent: agentView(role),
                    status,
                    contextWarning: model === null ? null : contextWarning(model, window),
                };
                return c.json(response);
            },
            (e) => internalError(c, e, "save the agent selection"),
        );
    });

    routes.get("/models", async (c) => {
        holdConnection(c);
        const listed = await (setupListsModels() ? opts.listSetupModels(() => setup.startProxy(setupListsModels)) : opts.listModels());
        // A listing that failed is an ordinary outcome: the client offers a free-text model id.
        return c.json<ModelList>(modelListOf(listed));
    });

    routes.get("/settings", (c) => c.json(serverSettings()));

    routes.patch("/settings", async (c) => {
        const body = await readBody(c, patchSettingsBody);
        if (body.isErr()) return body.error;
        // The boot that the save starts sends the api key to this host, thus the host obeys the host check of the listing.
        // The save sends no request, thus a name that does not resolve now passes, and the boot probe reports it. The lookup
        // comes before the busy check and the phase check, because a setup step or a boot can start during it.
        const apiKeyBase = body.value.embedding?.mode === "api-key" ? body.value.embedding.baseURL : undefined;
        if (apiKeyBase !== undefined) {
            const host = await opts.checkHost(apiKeyBase);
            if (host.isErr() && host.error.type === "refused") {
                return apiError(c, "validation_error", host.error.reason, { formErrors: [], fieldErrors: { embedding: [host.error.reason] } });
            }
        }
        // A setup step that runs uses the engine and the Postgres settings: a change under it would split it. The boot reads
        // the engine selection one time, thus a change would start the engine that the person turned off.
        const stack = body.value.runtime !== undefined || body.value.postgres !== undefined;
        if (stack && setup.busy())
            return apiError(c, "conflict", "A setup step runs: an engine selection, a Postgres job, or a start of the proxy. Wait for its end.");
        if (stack || body.value.embedding !== undefined) {
            const booting = bootConflict(c, boot, setup, "The engine, the Postgres, and the embedding settings");
            if (booting !== null) return booting;
        }
        const embedding = body.value.embedding;
        if (embedding?.mode === "api-key" && embedding.apiKey === undefined && readConfig().embedding.apiKey === undefined) {
            const message = "The config holds no api key, thus an `api-key` backend must send one.";
            return apiError(c, "validation_error", message, { formErrors: [], fieldErrors: { embedding: [message] } });
        }
        return saveSettings(body.value).match(
            () => {
                // A change can finish the setup or fix a failed boot. The attempt does nothing in `starting` and in
                // `ready`: a change after `ready` applies through the restart of the server.
                void boot.start();
                return c.json(serverSettings());
            },
            (e) => internalError(c, e, "save the settings"),
        );
    });

    routes.get("/embedding-models", async (c) => {
        holdConnection(c);
        const baseUrl = c.req.query("baseUrl") ?? DEFAULT_API_BASE_URL;
        const apiKey = c.req.header(EMBEDDING_API_KEY_HEADER);
        if (apiKey === undefined || apiKey.trim() === "") {
            return apiError(c, "validation_error", `Send the api key of the endpoint in the \`${EMBEDDING_API_KEY_HEADER}\` header.`);
        }
        const host = await opts.checkHost(baseUrl);
        if (host.isErr()) return apiError(c, "validation_error", host.error.reason, { formErrors: [], fieldErrors: { baseUrl: [host.error.reason] } });
        // Each listing failure is an ordinary outcome: the client then asks for the model id.
        const listed = await opts.listEmbeddingModels(baseUrl, apiKey.trim(), AbortSignal.timeout(EMBEDDING_MODELS_TIMEOUT_MS));
        const body: EmbeddingModelList = listed.match(
            (models): EmbeddingModelList => ({ models }),
            (error): EmbeddingModelList => ({ models: null, reason: error.type }),
        );
        return c.json(body);
    });

    routes.get("/sandbox", async (c) => {
        holdConnection(c);
        return c.json(await opts.sandboxReadiness());
    });

    routes.post("/open-directory", async (c) => {
        const body = await readBody(c, openFolderBody);
        if (body.isErr()) return body.error;
        const folder = await folderForTarget(c, body.value);
        if (folder.isErr()) return folder.error;
        // The directories-only guard tests the resolved candidate of every target: an existence probe alone passes a file.
        const onDisk = await statResultAsync(folder.value, "openFolder");
        if (onDisk.isErr()) {
            if (!ABSENT_STAT_CODES.has(errnoCode(onDisk.error.cause) ?? "")) return internalError(c, onDisk.error, "stat the folder");
            return apiError(c, "not_found", `The folder ${folder.value} is not on disk.`);
        }
        if (!onDisk.value.isDirectory()) return apiError(c, "conflict", `${folder.value} is a file, and the endpoint reveals directories only.`);
        // A reveal, never an open: the opener of macOS launches a package folder, and an agent can swap a folder
        // of its workspace for a link after the check, thus Linux opens the pinned folder above it.
        const opened = opts.reveal(folder.value, pinnedFolder(folder.value, true));
        if (opened.isErr()) {
            const failure = revealFailure(opened.error);
            getLogger("server").warn({ failure, path: folder.value }, "could not reveal a folder in the file manager");
        }
        return c.json({ opened: opened.isOk() } satisfies OpenFolderResult);
    });

    return routes;
}

/** The word that the log names for a failed reveal. */
function revealFailure(e: OpenExternalError): string | null {
    switch (e.type) {
        case "open_failed":
            return e.code;
        case "no_display":
        case "refused":
            return e.reason;
        case "no_reveal":
            return e.type;
        default: {
            const exhaustive: never = e;
            throw new Error(`unhandled reveal error: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** The folder one target of `POST /open-directory` names, or the error response to send instead. */
async function folderForTarget(c: Context<ServerEnv>, requested: OpenFolderBody): Promise<Result<string, Response>> {
    switch (requested.target) {
        case "data_dir":
            return ok(env.dataDir);
        case "logs_dir":
            return ok(env.logDir);
        case "reference_store": {
            const refsDir = resolveRefsDir();
            if (refsDir.isErr())
                return err(
                    apiError(
                        c,
                        "conflict",
                        `The \`refs.dir\` path "${refsDir.error.value}" in config.json is relative. The path must be absolute, or start with \`~/\`.`,
                    ),
                );
            return ensureStoreFolder(c, refsDir.value);
        }
        case "package_store":
            return ensureStoreFolder(c, env.packageStoreDir);
        case "source":
            return sourceFolder(c, requested.projectId, requested.sourceId);
        case "output_dir":
        case "workspace":
            return analysisFolder(c, requested);
        default: {
            const _exhaustive: never = requested;
            return _exhaustive;
        }
    }
}

/** The folder of a target that carries an `analysisId`: the analysis row must exist and match the id exactly. */
async function analysisFolder(
    c: Context<ServerEnv>,
    requested: Extract<OpenFolderBody, { target: "output_dir" | "workspace" }>,
): Promise<Result<string, Response>> {
    const analysis = findAnalysis(requested.analysisId);
    if (analysis.isErr()) return err(internalError(c, analysis.error, "read the analysis"));
    // `findAnalysis` also matches a name, and the body field is an id.
    if (analysis.value === null || analysis.value.id !== requested.analysisId) {
        return err(apiError(c, "not_found", `No analysis ${requested.analysisId}.`));
    }
    switch (requested.target) {
        case "output_dir":
            // The same folder as `POST {A}/output-dir`: an existing one as it is, else the server makes it.
            return (await locateOrEnsureOutputDir(analysis.value)).match(
                (dir) => ok(dir),
                (e) => (e.type === "workspace_unavailable" ? err(apiError(c, "conflict", e.message)) : err(internalError(c, e, "make the workspace folder"))),
            );
        case "workspace":
            return workspaceFolder(c, requested.analysisId, requested.path);
        default: {
            const _exhaustive: never = requested;
            return _exhaustive;
        }
    }
}

/**
 * The jailed `workspace` folder: the same rule as the `workspace-file` kind of `POST {A}/artifacts/resolve`.
 * A bad form is 400; an unresolvable root is 409; a path outside the workspace, also through a symbolic
 * link, is 404. An absent path returns its candidate, and the disk guard answers 404, also for a path
 * that is inside only as text.
 */
async function workspaceFolder(c: Context<ServerEnv>, analysisId: string, path: string): Promise<Result<string, Response>> {
    if (validatePath(path) !== null) {
        return err(apiError(c, "validation_error", "The `path` of a `workspace` target must be a relative path with no `..` segment."));
    }
    const root = await workspaceReadRoot(analysisId);
    if (root.isErr()) {
        return err(
            root.error.type === "workspace_unavailable"
                ? apiError(c, "conflict", root.error.message)
                : internalError(c, root.error, "resolve the workspace root"),
        );
    }
    const candidate = resolve(root.value.text, path);
    const verdict = await classifyRealPath([root.value], candidate);
    if (verdict.isErr()) return err(internalError(c, verdict.error, "resolve the workspace path"));
    if (verdict.value.type === "outside") {
        return err(apiError(c, "not_found", `The path ${path} resolves outside the workspace of the analysis.`));
    }
    return ok(candidate);
}

/**
 * The folder of a source of a project: the stored path of a folder source, or the parent folder of a file source.
 * A source of another project is 404, and a source that the source rules refuse now is 409. The disk guard answers
 * for a path that names nothing.
 */
async function sourceFolder(c: Context<ServerEnv>, projectId: string, sourceId: string): Promise<Result<string, Response>> {
    const found = getProjectSource(projectId, sourceId, SOURCE_CHANNEL);
    if (found.isErr()) return err(internalError(c, found.error, "read the source"));
    if (found.value === null) return err(apiError(c, "not_found", `The project ${projectId} has no source ${sourceId}.`));
    const source = found.value.source;
    const checked = await checkSourcePath({ given: source.path, agentBase: null }, await readProtectedFolders());
    // A source on a disk that is not connected does not resolve: the disk guard gives the 404 of a path that names nothing.
    if (checked.isErr() && checked.error !== "unresolved") {
        return err(apiError(c, "conflict", `The source ${source.path} is refused: ${describeSourceRule(checked.error)}`));
    }
    return ok(source.isDir ? source.path : dirname(source.path));
}

/** A store folder as it is, else made first. A file where the folder belongs reaches the disk guard. */
async function ensureStoreFolder(c: Context<ServerEnv>, dir: string): Promise<Result<string, Response>> {
    if (await pathExistsAsync(dir)) return ok(dir);
    const made = await mkdirResultAsync(dir, "openFolder");
    return made.isErr() ? err(internalError(c, made.error, "make the folder")) : ok(dir);
}

/**
 * The saved choice of the observer: its own model, else its default. A proxy connection shows the default as Auto. A
 * direct connection has no Auto, thus it shows the default, which is the choice of the chat agent.
 */
function observerSaved(connection: ResolvedModelConnection, harnessModel: string | null): AgentView["saved"] {
    const own = connection.agents.observer;
    if (typeof own === "string") return { model: own };
    if (connection.mode === "cliproxy") return { model: null };
    const choice = savedModelChoice(connection, harnessModel, "observer");
    return typeof choice === "string" ? { model: choice } : null;
}

function isAgentName(role: string): role is AgentName {
    return isMember(AGENT_NAMES, role);
}

/** One agent: its choice in the config, and its selection as the live switch has it. Before the runtime installs the switch, it has no current selection. */
function agentView(role: AgentName): AgentView {
    const efforts = currentAgentEfforts();
    const connection = resolveModelConnection();
    const harnessModel = resolveHarnessConfig().model;
    const saved = (): AgentView["saved"] => {
        if (role === "observer") return observerSaved(connection, harnessModel);
        const choice = savedModelChoice(connection, harnessModel, role);
        return choice === undefined ? null : { model: choice };
    };
    return {
        role,
        saved: saved(),
        effort: resolveAgentEfforts()[role],
        current: efforts === null ? null : { model: currentAgentModels()[role], effort: efforts[role] },
        pending: pendingAgentSelections().get(role) ?? null,
        auto: connection.mode === "cliproxy",
    };
}

/** The size of the file at `path`, or `null` when no file can be read there. The size is only a readout. */
function fileBytes(path: string): number | null {
    return statResult(path, "read the size of the built-in embedding model").match(
        (stats) => (stats.isFile() ? stats.size : null),
        () => null,
    );
}

/** The server keys of the config, with the Postgres connection resolved and the embedding defaults. Each secret stays out: the body says only if it is set. */
function serverSettings(): ServerSettings {
    const config = readConfig();
    const { apiKey, ...embedding } = config.embedding;
    return {
        telemetry: config.telemetry,
        runtime: config.runtime ?? null,
        postgres: postgresSettings(config),
        embedding: { ...embedding, apiKeySet: apiKey !== undefined },
        embeddingDefaults: {
            apiBaseUrl: DEFAULT_API_BASE_URL,
            apiDimensions: DEFAULT_API_EMBEDDING_DIMENSIONS,
            localDimensions: LOCAL_EMBEDDING_DIMENSIONS,
            builtinModelPath: env.embeddingModelPath,
            builtinModelName: MODEL_NAME,
            builtinModelPublisher: MODEL_PUBLISHER,
            builtinModelBytes: fileBytes(env.embeddingModelPath),
        },
        dataDir: env.dataDir,
        serverLogPath: env.serverLogPath,
    };
}

/**
 * Write the keys of `patch` over the config. A Postgres field that equals its channel default is not
 * frozen into the file, because `config.json` is shared by both build channels, and an all-defaults
 * connection drops the `postgres` key (refer to `explicitPostgresFields`). A secret that the patch does not
 * send keeps its stored value, because no client has it.
 */
function saveSettings(patch: SettingsPatch): Result<void, ConfigError> {
    const read = readConfigForWrite();
    if (read.isErr()) return err(read.error);
    const config = read.value;
    const embedding = patch.embedding?.mode === "api-key" ? { ...patch.embedding, apiKey: patch.embedding.apiKey ?? config.embedding.apiKey } : patch.embedding;
    // A key that the patch omits keeps its stored value, thus it stays absent from the patch layer: an `undefined`
    // value would overwrite the stored one. `runtime: null` is the one explicit clear.
    const next: Config = { ...config };
    if (patch.telemetry !== undefined) next.telemetry = patch.telemetry;
    if (patch.runtime !== undefined) next.runtime = patch.runtime ?? undefined;
    if (embedding !== undefined) next.embedding = embedding;
    if (patch.postgres !== undefined) {
        const explicit = explicitPostgresFields({ ...patch.postgres, password: patch.postgres.password ?? resolvePostgresConfig().password });
        next.postgres = Object.keys(explicit).length === 0 ? undefined : explicit;
    }
    return writeConfig(next);
}

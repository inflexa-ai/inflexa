import { describe, expect, spyOn, test } from "bun:test";
import { testRender } from "@opentui/solid";

import { z } from "zod";

import type { PutAgentRequest, AgentList, AgentName, ModelList } from "../../api/machine.ts";
import { API_VERSION, type ServerState } from "../../api/server.ts";
import { DEFAULT_CLIENT_OPTS } from "../../client/api.ts";
import { AGENT_EFFORTS } from "../../lib/config.ts";
import { asStr256 } from "../../lib/types.ts";
import { appRenderLifecycle } from "../../test_support/app_render.ts";
import { fakeClient, type FakeResponse } from "../../test_support/fake_client.ts";
import type { Analysis } from "../../types/analysis.ts";
import { App } from "../app.tsx";
import { __setBootStateForTest, bootState } from "../hooks/boot.ts";

const { dir } = appRenderLifecycle("inflexa-app-setup-models-");

const analysis: Analysis = {
    id: "analysis-setup-models",
    createdAt: 0,
    updatedAt: 0,
    name: asStr256("setup-models-test"),
    slug: "setup-models-test",
    anchorId: "anchor-setup-models",
    projectId: null,
};

const choiceBody = z.object({ model: z.string().nullable(), effort: z.enum(AGENT_EFFORTS) });

/**
 * A server in `setup_required` with only `models` missing. It saves each choice of `PUT /api/v1/agents/:role`, and it is
 * `ready` when each agent has one.
 */
function modelsStepServer(mode: "cliproxy" | "direct" = "cliproxy") {
    const auto = mode === "cliproxy";
    const saved: Record<AgentName, PutAgentRequest | null> = {
        conversation: null,
        sandbox: auto ? null : { model: "claude-opus-5-5", effort: "medium" },
        observer: null,
    };
    const state = (): ServerState => {
        const identity = { version: "0.0.0-test", apiVersion: API_VERSION, startedAt: "2026-12-10T08:00:00.000Z", stopping: null };
        return saved.conversation !== null && saved.sandbox !== null
            ? { ...identity, phase: "ready", connection: { provider: "anthropic", mode, model: "claude-opus-5-5" } }
            : { ...identity, phase: "setup_required", missing: ["models"], postgresJob: null, setupBusy: false };
    };
    const agents = (): AgentList => ({
        agents: [
            { role: "conversation", saved: saved.conversation, effort: "high", current: null, pending: null, auto },
            { role: "sandbox", saved: saved.sandbox, effort: "medium", current: null, pending: null, auto },
        ],
        auto,
    });
    const models: ModelList = {
        models: [
            { id: "claude-opus-5-5", efforts: ["low", "medium", "high"], releasedAt: null },
            { id: "claude-sonnet-5-5", efforts: ["low", "medium", "high"], releasedAt: null },
        ],
    };
    const ok = (body: unknown): FakeResponse => ({ status: 200, body });
    return fakeClient((req) => {
        switch (`${req.method} ${req.path}`) {
            case "GET /api/v1/server":
            case "POST /api/v1/server/boot":
                return ok(state());
            case "GET /api/v1/agents":
                return ok(agents());
            case "GET /api/v1/models":
                return ok(models);
            case "PUT /api/v1/agents/conversation":
            case "PUT /api/v1/agents/sandbox": {
                const role: AgentName = req.path.endsWith("/sandbox") ? "sandbox" : "conversation";
                saved[role] = choiceBody.parse(req.body);
                return ok({ agent: agents().agents.find((agent) => agent.role === role), status: "scheduled", contextWarning: null });
            }
            default:
                return { status: 404, body: { error: "not_found", message: "the test serves no such route" } };
        }
    });
}

type ModelsStep = {
    readonly setup: Awaited<ReturnType<typeof testRender>>;
    readonly shows: (text: string) => Promise<void>;
    readonly frame: () => string;
};

/** Render the app against `server` in the models step, run `body`, and restore the client. */
async function withModelsStep(server: ReturnType<typeof modelsStepServer>, body: (step: ModelsStep) => Promise<void>): Promise<void> {
    const discover = spyOn(DEFAULT_CLIENT_OPTS, "discover").mockImplementation(() => server.opts.discover());
    const fetch = spyOn(DEFAULT_CLIENT_OPTS, "fetch").mockImplementation((url, init) => server.opts.fetch(url, init));
    const setup = await testRender(() => <App workingDir={dir()} analysis={analysis} />, { width: 100, height: 30 });
    let frame = "";
    const shows = async (text: string): Promise<void> => {
        for (let i = 0; i < 100 && !frame.includes(text); i++) {
            await Promise.sleep(20);
            await setup.renderOnce();
            frame = setup.captureCharFrame();
        }
        expect(frame).toContain(text);
    };
    try {
        __setBootStateForTest({ phase: "setup", missing: ["models"], job: null });
        await body({ setup, shows, frame: () => frame });
    } finally {
        setup.renderer.destroy();
        fetch.mockRestore();
        discover.mockRestore();
    }
}

describe("App offers the models step of the setup", () => {
    test("scenario: the models step asks for each agent — Auto for the chat agent, a listed model for the sandbox agent, then the boot", async () => {
        const server = modelsStepServer();
        await withModelsStep(server, async ({ setup, shows, frame }) => {
            await shows("Select the chat model");
            expect(frame()).toContain("Auto");
            expect(frame()).toContain("claude-opus-5-5");
            setup.mockInput.pressEnter();

            await shows("Select the sandbox model");
            setup.mockInput.pressArrow("down");
            await shows("medium");
            setup.mockInput.pressEnter();
            for (let i = 0; i < 100 && bootState().phase !== "ready"; i++) await Promise.sleep(20);
            expect(bootState().phase).toBe("ready");

            expect(server.requests.filter((req) => req.method === "PUT")).toEqual([
                { method: "PUT", path: "/api/v1/agents/conversation", body: { model: null, effort: "high" } },
                { method: "PUT", path: "/api/v1/agents/sandbox", body: { model: "claude-opus-5-5", effort: "medium" } },
            ]);
            // The server starts the boot after the last choice, thus the chat asks for none.
            expect(server.requests.filter((req) => req.path === "/api/v1/server/boot")).toEqual([]);
        });
    });

    test("scenario: a direct connection — the step offers no Auto row, and a listed model saves", async () => {
        const server = modelsStepServer("direct");
        await withModelsStep(server, async ({ setup, shows, frame }) => {
            await shows("Select the chat model");
            await shows("claude-opus-5-5");
            expect(frame()).not.toContain("Auto");
            setup.mockInput.pressEnter();
            for (let i = 0; i < 100 && bootState().phase !== "ready"; i++) await Promise.sleep(20);

            expect(server.requests.filter((req) => req.method === "PUT")).toEqual([
                { method: "PUT", path: "/api/v1/agents/conversation", body: { model: "claude-opus-5-5", effort: "high" } },
            ]);
        });
    });
});

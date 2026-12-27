import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { testRender } from "@opentui/solid";
import { z } from "zod";

import type { ServerSettings } from "../../api/machine.ts";
import { API_VERSION } from "../../api/server.ts";
import type { ClientOpts } from "../../client/api.ts";
import { fetchSettings } from "../../client/machine.ts";
import { env } from "../../lib/env.ts";
import { unknownRecordSchema } from "../../lib/json_record.ts";
import { fakeFetch, fetchInputUrl, respondWith } from "../../test_support/fake_fetch.ts";
import { heldBoot, idleBoot, startTestServer, type TestServer } from "../../test_support/server.ts";
import { ConfigApp } from "../app_config.tsx";
import { dialogClear, dialogIsOpen } from "../components/dialog/dialog_host.tsx";
import { present } from "../../lib/present.ts";
import { parsedJson } from "../../test_support/json.ts";
import { requestBodyText } from "../../test_support/request_body.ts";
import { makeSettle, renderUntil } from "../../test_support/tui.ts";

// The embedding-backend wiring drives the REAL ConfigApp (standalone: it installs its own keymap root
// and DialogOverlay) through the keyboard bus, against a local server in this process (the settings and the
// embedding-model routes), covering the async/stateful dialog chains that unit tests
// can't reach: openEmbeddingPicker → startBackendFlow → the api-key fetch chain (SelectDialog on success,
// free-text prompt on failure, dead-flow guard on supersede) and the custom-GGUF FilePicker flow. Each
// case asserts the PERSISTED config block (via `s` save + reading env.configPath in the XDG test sandbox),
// which is the only place the "omit dimensions at the default width" rule is observable — the summary row
// always prints a fallback width, so the absence of the key never shows there.

// Captured ONCE so the per-test stub is always restored regardless of which test set it (the api_models
// test's idiom). The XDG sandbox (test preload) gives every ConfigApp an isolated, defaults-only config.
const realFetch = globalThis.fetch;

let server: TestServer;

beforeEach(() => {
    // The settings route refuses a Postgres or an embedding change while the server boots, thus the server waits for its setup.
    const startedAt = new Date().toISOString();
    const waiting = heldBoot({ version: "0.0.0-test", apiVersion: API_VERSION, startedAt, phase: "setup_required", missing: ["embedding"], postgresJob: null });
    server = startTestServer({ boot: waiting.boot });
});

afterEach(async () => {
    globalThis.fetch = realFetch;
    dialogClear();
    await server.stop();
    // Leave the shared sandbox config pristine: a saved api-key/local block here would otherwise seed the
    // next test's (and other files') ConfigApp with a non-default embedding backend.
    rmSync(env.configPath, { force: true });
});

/** The settings screen over the settings of the test server, as `inflexa config` opens it. */
async function configNode(clientOpts: ClientOpts = server.clientOpts): Promise<() => ReturnType<typeof ConfigApp>> {
    const settings: ServerSettings = (await fetchSettings(server.clientOpts))._unsafeUnwrap();
    return () => <ConfigApp settings={settings} clientOpts={clientOpts} />;
}

/** The test server's client options, with the body of each `PATCH` request recorded as it was sent. */
function recordingClientOpts(): { readonly clientOpts: ClientOpts; readonly patchBodies: string[] } {
    const patchBodies: string[] = [];
    const clientOpts: ClientOpts = {
        discover: server.clientOpts.discover,
        fetch: (url, init) => {
            if (init.method === "PATCH") patchBodies.push(requestBodyText(init));
            return server.clientOpts.fetch(url, init);
        },
    };
    return { clientOpts, patchBodies };
}

/**
 * Install `stub` as the global fetch for each request that is not to the test server. The embedding-model
 * route of the server calls the endpoint through the global fetch, and the client reaches the server through
 * it too, thus only the first must meet the stub.
 */
function stubOutsideServer(stub: typeof globalThis.fetch): void {
    // Test-only replacement of the global fetch: afterEach restores the captured real fetch.
    globalThis.fetch = fakeFetch((input, init) =>
        String(input instanceof Request ? input.url : input).startsWith(server.baseUrl) ? realFetch(input, init) : stub(input, init),
    );
}

type Setup = Awaited<ReturnType<typeof testRender>>;

// Below the 5 s of a test, thus a mark that never came is what the failure names.
const STEP_LIMIT_MS = 4_000;

/**
 * Wait for `shows`, then settle. A step that calls the server or reads a folder has no fixed duration, thus it names the
 * text or the condition that marks its end. The settle itself covers the key handling: opentui holds a lone ESC ~20ms.
 */
async function settle(setup: Setup, shows?: string | (() => boolean)): Promise<void> {
    if (shows !== undefined) {
        const held = await renderUntil(setup, typeof shows === "string" ? () => frame(setup).includes(shows) : shows, STEP_LIMIT_MS);
        if (!held) throw new Error(`the step never showed ${String(shows)}, and the screen is:\n${frame(setup)}`);
    }
    await makeSettle(setup, 35)();
}

function frame(setup: Setup): string {
    return setup
        .captureCharFrame()
        .split("\n")
        .map((l) => l.trimEnd())
        .join("\n");
}

const persistedEmbeddingSchema = z.looseObject({ embedding: unknownRecordSchema.optional() });

/** The `embedding` block as it was actually written to disk — the ground truth for the Item A rule. */
function persistedEmbedding(): Record<string, unknown> {
    // The on-disk config is validated JSON the ConfigApp just wrote; reading it raw (not through readConfig)
    // keeps the assertion honest about which keys are literally present.
    return parsedJson(readFileSync(env.configPath, "utf8"), persistedEmbeddingSchema).embedding ?? {};
}

// Embedding is the last of the nine sections (telemetry, theme, runtime, the five postgres fields, then
// embedding), so eight arrow-downs from the fixed top origin land on it.
async function focusEmbeddingSection(setup: Setup): Promise<void> {
    for (let i = 0; i < 8; i++) setup.mockInput.pressArrow("down");
    await settle(setup);
}

/** From the focused embedding row, open the backend picker and choose the item at `downs` (0-indexed). */
async function chooseBackend(setup: Setup, downs: number): Promise<void> {
    setup.mockInput.pressEnter(); // Enter on the embedding section opens the "Embedding backend" picker
    await settle(setup);
    for (let i = 0; i < downs; i++) setup.mockInput.pressArrow("down");
    setup.mockInput.pressEnter();
    await settle(setup);
}

// The picker order is builtin(0), custom(1), api-key(2), off(3).
const API_KEY_CHOICE = 2;
const CUSTOM_GGUF_CHOICE = 1;

/** Accept the seeded default base URL, then enter the api key — which fires the model probe. */
async function submitDefaultBaseUrlAndKey(setup: Setup, key: string): Promise<void> {
    setup.mockInput.pressEnter(); // accept the pre-seeded DEFAULT_API_BASE_URL
    await settle(setup, "embedding.apiKey");
    await setup.mockInput.typeText(key);
    setup.mockInput.pressEnter();
    await settle(setup);
}

/** Replace a prompt's seeded value (cursor sits at its end) with `next`, then submit. */
async function replaceAndSubmit(setup: Setup, seededLength: number, next: string): Promise<void> {
    for (let i = 0; i < seededLength; i++) setup.mockInput.pressBackspace();
    await setup.mockInput.typeText(next);
    await settle(setup);
    setup.mockInput.pressEnter();
    await settle(setup);
}

/**
 * From the FilePicker rooted at the real home, filter to the fixture dir, descend into it, select the
 * lone `my-model.gguf`, and confirm the batch — the deterministic route to a controlled file under a root
 * the flow hardcodes. Uses the filter (not blind arrow-walking) so a crowded real home never shifts it.
 */
async function browseToFixtureGguf(setup: Setup, fixtureName: string): Promise<void> {
    setup.mockInput.pressKey("i"); // focus the filter (INSERT)
    await setup.mockInput.typeText(fixtureName); // narrow the home listing to the fixture dir alone
    await settle(setup, `${fixtureName}/`);
    setup.mockInput.pressEscape(); // blur to NORMAL (filter text persists; the dir stays the sole match)
    await settle(setup);
    setup.mockInput.pressArrow("right"); // descend into the fixture dir (resets the filter)
    await settle(setup, "my-model.gguf");
    setup.mockInput.pressArrow("down"); // .. → my-model.gguf
    setup.mockInput.pressKey(" "); // select the file
    setup.mockInput.pressEnter(); // confirm the batch
}

describe("ConfigApp embedding backend wiring (rendered, real keyboard bus)", () => {
    test("api-key happy path: fetched model picker, a 1536 width omits dimensions", async () => {
        stubOutsideServer(
            resolvingFetch({
                data: [{ id: "gpt-4o" }, { id: "text-embedding-3-large" }, { id: "text-embedding-3-small" }],
            }),
        );
        const setup = await testRender(await configNode(), { width: 100, height: 44 });
        try {
            await settle(setup);
            await focusEmbeddingSection(setup);
            await chooseBackend(setup, API_KEY_CHOICE);
            expect(frame(setup)).toContain("embedding.baseURL");

            await submitDefaultBaseUrlAndKey(setup, "sk-test-123");
            await settle(setup, "Embedding model");

            // The listing resolved into the model picker, embedding-only and sorted; the chat model dropped.
            expect(frame(setup)).toContain("Embedding model");
            expect(frame(setup)).toContain("text-embedding-3-small");
            expect(frame(setup)).not.toContain("gpt-4o");

            setup.mockInput.pressEnter(); // pick the first row (sorted: text-embedding-3-large)
            await settle(setup);
            expect(frame(setup)).toContain("Vector dimensions");

            setup.mockInput.pressEnter(); // accept the seeded 1536 default
            await settle(setup);

            // The summary row switched from the default "off" to the api-key backend.
            expect(frame(setup)).toContain("embedding: api-key — text-embedding-3-large (1536-dim)");

            setup.mockInput.pressKey("s"); // save
            await settle(setup, "Saved.");
            // Item A: at the 1536 default the key is omitted, exactly as the local branches drop 384.
            expect(persistedEmbedding()).toEqual({
                mode: "api-key",
                apiKey: "sk-test-123",
                baseURL: "https://api.openai.com/v1",
                model: "text-embedding-3-large",
            });
        } finally {
            setup.renderer.destroy();
        }
    });

    test("api-key happy path: a non-default width records dimensions", async () => {
        stubOutsideServer(resolvingFetch({ data: [{ id: "text-embedding-3-small" }] }));
        const setup = await testRender(await configNode(), { width: 100, height: 44 });
        try {
            await settle(setup);
            await focusEmbeddingSection(setup);
            await chooseBackend(setup, API_KEY_CHOICE);
            await submitDefaultBaseUrlAndKey(setup, "sk-abc");
            await settle(setup, "Embedding model");

            expect(frame(setup)).toContain("Embedding model");
            setup.mockInput.pressEnter(); // the sole embedding id
            await settle(setup);
            expect(frame(setup)).toContain("Vector dimensions");

            await replaceAndSubmit(setup, "1536".length, "3072"); // width differs from the 1536 default

            expect(frame(setup)).toContain("embedding: api-key — text-embedding-3-small (3072-dim)");

            setup.mockInput.pressKey("s");
            await settle(setup, "Saved.");
            expect(persistedEmbedding()).toEqual({
                mode: "api-key",
                apiKey: "sk-abc",
                baseURL: "https://api.openai.com/v1",
                model: "text-embedding-3-small",
                dimensions: 3072,
            });
        } finally {
            setup.renderer.destroy();
        }
    });

    test("fetch failure: warn notice + free-text model prompt still lands the block", async () => {
        stubOutsideServer(resolvingFetch({ error: "unauthorized" }, 401)); // non-2xx → listing fails
        const setup = await testRender(await configNode(), { width: 100, height: 44 });
        try {
            await settle(setup);
            await focusEmbeddingSection(setup);
            await chooseBackend(setup, API_KEY_CHOICE);
            await submitDefaultBaseUrlAndKey(setup, "sk-x");
            await settle(setup, "Could not list models");

            // Every listing failure degrades identically: a warn notice, then a free-text prompt — NOT the
            // SelectDialog. `embedding.model` (the prompt title) is distinct from `Embedding model` (the picker).
            expect(frame(setup)).toContain("Could not list models");
            expect(frame(setup)).toContain("embedding.model");
            expect(frame(setup)).not.toContain("Embedding model");

            await setup.mockInput.typeText("my-own-embedder");
            setup.mockInput.pressEnter();
            await settle(setup);
            expect(frame(setup)).toContain("Vector dimensions");

            setup.mockInput.pressEnter(); // accept 1536
            await settle(setup);

            setup.mockInput.pressKey("s");
            await settle(setup, "Saved.");
            expect(persistedEmbedding()).toEqual({
                mode: "api-key",
                apiKey: "sk-x",
                baseURL: "https://api.openai.com/v1",
                model: "my-own-embedder",
            });
        } finally {
            setup.renderer.destroy();
        }
    });

    test("custom GGUF: a 384 width omits dimensions; a non-384 width records it", async () => {
        // openCustomGgufFlow roots the FilePicker at homedir() with no injection seam, and Bun caches
        // os.homedir() at process start (a mid-test $HOME override does NOT move it — verified), so the
        // only way to drive the REAL picker is to seed a fixture UNDER the real home and browse to it. The
        // dir is uniquely named and reaped in `finally`. realpath so the picker's canonical value space
        // matches (the onConfirm path is resolve(canonical cwd, name)). No fetch — the flow is fully local.
        const fixture = realpathSync(mkdtempSync(join(homedir(), "inflexa-gguf-render-test-")));
        const fixtureName = basename(fixture);
        writeFileSync(join(fixture, "my-model.gguf"), "x");
        const modelPath = join(fixture, "my-model.gguf");
        const setup = await testRender(await configNode(), { width: 100, height: 44 });
        try {
            await settle(setup);
            await focusEmbeddingSection(setup);

            // --- 384 (the built-in width) → dimensions omitted ---
            await chooseBackend(setup, CUSTOM_GGUF_CHOICE);
            expect(frame(setup)).toContain("Select input files"); // the FilePicker title
            await browseToFixtureGguf(setup, fixtureName);
            await settle(setup, "Vector dimensions");
            expect(frame(setup)).toContain("Vector dimensions");

            setup.mockInput.pressEnter(); // accept the seeded 384 default
            await settle(setup);
            setup.mockInput.pressKey("s");
            await settle(setup, "Saved.");
            const at384 = persistedEmbedding();
            expect(at384).toEqual({ mode: "local", modelPath });
            expect(at384.dimensions).toBeUndefined();

            // --- a non-384 width → dimensions recorded ---
            await chooseBackend(setup, CUSTOM_GGUF_CHOICE);
            await browseToFixtureGguf(setup, fixtureName);
            await settle(setup, "Vector dimensions");
            expect(frame(setup)).toContain("Vector dimensions");

            await replaceAndSubmit(setup, "384".length, "768");
            setup.mockInput.pressKey("s");
            // "Saved." of the first save can still show, thus the file marks this one.
            await settle(setup, () => persistedEmbedding().dimensions === 768);
            expect(persistedEmbedding()).toEqual({ mode: "local", modelPath, dimensions: 768 });
        } finally {
            rmSync(fixture, { recursive: true, force: true });
            setup.renderer.destroy();
        }
    });

    test("dead-flow guard: a superseded probe's late resolve pushes no dialog and changes no notice", async () => {
        const calls = installControllableFetch();
        const setup = await testRender(await configNode(), { width: 100, height: 44 });
        try {
            await settle(setup);
            await focusEmbeddingSection(setup);

            // First probe: fetch #1 is held pending, so the flow parks on the "Fetching models…" notice with
            // no model picker yet.
            await chooseBackend(setup, API_KEY_CHOICE);
            await submitDefaultBaseUrlAndKey(setup, "sk-one");
            await settle(setup, () => calls.length === 1);
            expect(calls.length).toBe(1);
            expect(frame(setup)).toContain("Fetching models");
            expect(dialogIsOpen()).toBe(false);

            // Re-enter the flow (embedding row is still focused): probe #2 aborts and supersedes #1, taking
            // over the tracked controller.
            await chooseBackend(setup, API_KEY_CHOICE);
            await submitDefaultBaseUrlAndKey(setup, "sk-two");
            await settle(setup, () => calls.length === 2);
            expect(calls.length).toBe(2);

            // The stale probe resolves LATE. Its continuation sees the controller mismatch and runs nothing —
            // no SelectDialog, no notice change.
            present(calls[0]).resolve({ data: [{ id: "text-embedding-3-small" }] });
            await settle(setup);
            expect(dialogIsOpen()).toBe(false);
            expect(frame(setup)).not.toContain("Embedding model");
            expect(frame(setup)).toContain("Fetching models");

            // The live probe still completes normally — the guard did not break the happy path.
            present(calls[1]).resolve({ data: [{ id: "text-embedding-3-large" }] });
            await settle(setup, "Embedding model");
            expect(dialogIsOpen()).toBe(true);
            expect(frame(setup)).toContain("Embedding model");
            expect(frame(setup)).toContain("text-embedding-3-large");
        } finally {
            setup.renderer.destroy();
        }
    });
});

describe("ConfigApp secrets (rendered, real keyboard bus)", () => {
    const secrets = ["pg-secret-1", "sk-secret-1"];
    const storedSecrets = { telemetry: false, postgres: { password: "pg-secret-1" }, embedding: { mode: "api-key", apiKey: "sk-secret-1" } };

    /** Write the config with a stored password and a stored api key, before the screen reads the settings. */
    function writeStoredSecrets(): void {
        mkdirSync(dirname(env.configPath), { recursive: true });
        writeFileSync(env.configPath, JSON.stringify(storedSecrets));
    }

    test("a stored secret shows `set` and never its value, and a new password reaches the config", async () => {
        writeStoredSecrets();
        const setup = await testRender(await configNode(), { width: 100, height: 44 });
        try {
            await settle(setup);
            // The password is the last of the five postgres fields: seven arrow-downs from the top.
            for (let i = 0; i < 7; i++) setup.mockInput.pressArrow("down");
            await settle(setup);
            expect(frame(setup)).toContain("password: set");
            setup.mockInput.pressArrow("down");
            await settle(setup);
            expect(frame(setup)).toContain("key set");
            expect(secrets.filter((secret) => frame(setup).includes(secret))).toEqual([]);

            setup.mockInput.pressArrow("up");
            setup.mockInput.pressEnter();
            await settle(setup);
            expect(frame(setup)).toContain("postgres.password");
            expect(secrets.filter((secret) => frame(setup).includes(secret))).toEqual([]);
            await setup.mockInput.typeText("pg-new-2");
            setup.mockInput.pressEnter();
            await settle(setup);
            setup.mockInput.pressKey("s");
            await settle(setup, "Saved.");

            // The config file is validated JSON that the server just wrote.
            const persisted: unknown = parsedJson(readFileSync(env.configPath, "utf8"), z.json());
            expect(persisted).toHaveProperty("postgres", { password: "pg-new-2" });
            expect(persisted).toHaveProperty("embedding", { mode: "api-key", apiKey: "sk-secret-1" });
        } finally {
            setup.renderer.destroy();
        }
    });

    test("an empty api key keeps the stored key, and the model id is typed with no probe", async () => {
        writeStoredSecrets();
        const calls = installControllableFetch();
        const setup = await testRender(await configNode(), { width: 100, height: 44 });
        try {
            await settle(setup);
            await focusEmbeddingSection(setup);
            await chooseBackend(setup, API_KEY_CHOICE);
            expect(frame(setup)).toContain("embedding.baseURL");

            await submitDefaultBaseUrlAndKey(setup, "");
            expect(frame(setup)).toContain("embedding.model");
            await setup.mockInput.typeText("text-embedding-3-large");
            setup.mockInput.pressEnter();
            await settle(setup);
            setup.mockInput.pressEnter(); // accept 1536
            await settle(setup);
            expect(frame(setup)).toContain("embedding: api-key — text-embedding-3-large (1536-dim), key set");

            setup.mockInput.pressKey("s");
            await settle(setup, "Saved.");
            expect(calls).toEqual([]);
            expect(persistedEmbedding()).toEqual({
                mode: "api-key",
                apiKey: "sk-secret-1",
                baseURL: "https://api.openai.com/v1",
                model: "text-embedding-3-large",
            });
        } finally {
            setup.renderer.destroy();
        }
    });

    test("a new address does not keep the stored key: the prompt demands a key", async () => {
        writeStoredSecrets();
        const calls = installControllableFetch();
        const setup = await testRender(await configNode(), { width: 100, height: 44 });
        try {
            await settle(setup);
            await focusEmbeddingSection(setup);
            await chooseBackend(setup, API_KEY_CHOICE);
            expect(frame(setup)).toContain("embedding.baseURL");
            await replaceAndSubmit(setup, "https://api.openai.com/v1".length, "https://second.example/v1");
            expect(frame(setup)).toContain("embedding.apiKey");
            expect(frame(setup)).not.toContain("Leave this empty to keep it");

            setup.mockInput.pressEnter();
            await settle(setup);
            expect(frame(setup)).toContain("An API key is required for this address.");
            expect(calls).toEqual([]);
        } finally {
            setup.renderer.destroy();
        }
    });
});

describe("ConfigApp save (rendered, real keyboard bus)", () => {
    test("a change to the theme alone sends no settings patch", async () => {
        const { clientOpts, patchBodies } = recordingClientOpts();
        const setup = await testRender(await configNode(clientOpts), { width: 100, height: 44 });
        try {
            await settle(setup);
            setup.mockInput.pressArrow("down"); // telemetry → theme
            setup.mockInput.pressArrow("right"); // the next theme
            await settle(setup);
            setup.mockInput.pressKey("s");
            await settle(setup, "Saved.");

            expect(frame(setup)).toContain("Saved.");
            expect(patchBodies).toEqual([]);
        } finally {
            setup.renderer.destroy();
        }
    });

    test("a change to one server setting sends a patch with that key alone", async () => {
        const { clientOpts, patchBodies } = recordingClientOpts();
        const setup = await testRender(await configNode(clientOpts), { width: 100, height: 44 });
        try {
            await settle(setup);
            setup.mockInput.pressArrow("right"); // telemetry on
            await settle(setup);
            setup.mockInput.pressKey("s");
            await settle(setup, "Saved.");

            expect(patchBodies).toHaveLength(1);
            const sent: unknown = parsedJson(patchBodies[0] ?? "", z.json());
            expect(sent).toStrictEqual({ telemetry: true });
        } finally {
            setup.renderer.destroy();
        }
    });

    test("a change to the container runtime alone sends a patch with the runtime key alone", async () => {
        const { clientOpts, patchBodies } = recordingClientOpts();
        const setup = await testRender(await configNode(clientOpts), { width: 100, height: 44 });
        try {
            await settle(setup);
            setup.mockInput.pressArrow("down"); // telemetry → theme
            setup.mockInput.pressArrow("down"); // theme → container runtime
            setup.mockInput.pressArrow("right"); // the next runtime
            await settle(setup);
            setup.mockInput.pressKey("s");
            await settle(setup, "Saved.");

            expect(patchBodies).toHaveLength(1);
            const sent: unknown = parsedJson(patchBodies[0] ?? "", z.json());
            expect(sent).toStrictEqual({ runtime: "docker" });
        } finally {
            setup.renderer.destroy();
        }
    });

    test("while the server boots, a runtime change is refused: the screen gives the reason, and no config is written", async () => {
        await server.stop();
        server = startTestServer({ boot: idleBoot() });
        const setup = await testRender(await configNode(), { width: 100, height: 44 });
        try {
            await settle(setup);
            setup.mockInput.pressArrow("down"); // telemetry → theme
            setup.mockInput.pressArrow("down"); // theme → container runtime
            setup.mockInput.pressArrow("right"); // the next runtime
            await settle(setup);
            setup.mockInput.pressKey("s");
            await settle(setup, "Failed to save:");

            expect(frame(setup)).toContain("Failed to save: The engine, the Postgres");
            expect(existsSync(env.configPath)).toBe(false);
        } finally {
            setup.renderer.destroy();
        }
    });

    test("a change to one postgres field alone sends a patch with the postgres key alone", async () => {
        const { clientOpts, patchBodies } = recordingClientOpts();
        const setup = await testRender(await configNode(clientOpts), { width: 100, height: 44 });
        try {
            await settle(setup);
            // The password is the last of the five postgres fields: seven arrow-downs from the top.
            for (let i = 0; i < 7; i++) setup.mockInput.pressArrow("down");
            await settle(setup);
            setup.mockInput.pressEnter();
            await settle(setup);
            await setup.mockInput.typeText("pg-new");
            setup.mockInput.pressEnter();
            await settle(setup);
            setup.mockInput.pressKey("s");
            await settle(setup, "Saved.");

            expect(patchBodies).toHaveLength(1);
            const sent: unknown = parsedJson(patchBodies[0] ?? "", z.json());
            expect(sent).toHaveProperty("postgres.password", "pg-new");
            expect(sent).not.toHaveProperty("telemetry");
            expect(sent).not.toHaveProperty("runtime");
            expect(sent).not.toHaveProperty("embedding");
        } finally {
            setup.renderer.destroy();
        }
    });

    test("a change to the embedding backend alone sends a patch with the embedding key alone", async () => {
        stubOutsideServer(resolvingFetch({ data: [{ id: "text-embedding-3-small" }] }));
        const { clientOpts, patchBodies } = recordingClientOpts();
        const setup = await testRender(await configNode(clientOpts), { width: 100, height: 44 });
        try {
            await settle(setup);
            await focusEmbeddingSection(setup);
            await chooseBackend(setup, API_KEY_CHOICE);
            await submitDefaultBaseUrlAndKey(setup, "sk-patch");
            await settle(setup, "Embedding model");
            setup.mockInput.pressEnter(); // the sole embedding id
            await settle(setup);
            setup.mockInput.pressEnter(); // accept the seeded 1536 default
            await settle(setup);
            setup.mockInput.pressKey("s");
            await settle(setup, "Saved.");

            expect(patchBodies).toHaveLength(1);
            const sent: unknown = parsedJson(patchBodies[0] ?? "", z.json());
            expect(sent).toStrictEqual({
                embedding: { mode: "api-key", apiKey: "sk-patch", baseURL: "https://api.openai.com/v1", model: "text-embedding-3-small" },
            });
        } finally {
            setup.renderer.destroy();
        }
    });
});

/** A fetch that resolves immediately with `body` as JSON at `status` — the api_models test's stub shape. */
function resolvingFetch(body: unknown, status = 200): typeof globalThis.fetch {
    return fakeFetch(respondWith(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
}

/** One in-flight probe: its URL plus the resolve/reject the test drives manually. */
type ProbeCall = {
    url: string;
    resolve: (body: unknown, status?: number) => void;
    reject: (reason?: unknown) => void;
};

/**
 * Install a fetch that never settles on its own: each call parks a pending promise and records its
 * resolve/reject so the test settles probes on its own schedule — the mechanism for the superseded-flow
 * guard, which hinges on a probe resolving AFTER a newer one replaced it.
 */
function installControllableFetch(): ProbeCall[] {
    const calls: ProbeCall[] = [];
    // Test-only fetch replacement: afterEach restores the captured real fetch.
    stubOutsideServer(
        fakeFetch(
            (input) =>
                new Promise<Response>((resolve, reject) => {
                    calls.push({
                        url: fetchInputUrl(input),
                        resolve: (body, status = 200) =>
                            resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })),
                        reject,
                    });
                }),
        ),
    );
    return calls;
}

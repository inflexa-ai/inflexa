import { describe, expect, test } from "bun:test";

import type { Config } from "../../../lib/config.ts";
import { resolveEmbedder } from "../resolve.ts";
import { awaitOk } from "../../../test_support/result.ts";

// A minimal Config base — only `embedding` varies per test; the rest are
// defaulted to satisfy the type without exercising unrelated schema fields.
function baseConfig(embedding: Config["embedding"]): Config {
    return { telemetry: false, theme: "tokyo-night", runtime: "docker", leaderTimeout: 2000, embedding };
}

describe("resolveEmbedder", () => {
    test("off mode → err embeddings_not_configured", () => {
        expect(resolveEmbedder(baseConfig({ mode: "off" }))._unsafeUnwrapErr().type).toBe("embeddings_not_configured");
    });

    test("an explicit off beside a set apiKey names the contradiction, not a bare 'not configured'", () => {
        // Reaching `off` with apiKey set means the user WROTE `mode: "off"` (an absent mode would have
        // been inferred to api-key by the config schema) — the message must point at that override.
        const { message } = resolveEmbedder(baseConfig({ mode: "off", apiKey: "sk-test" }))._unsafeUnwrapErr();
        expect(message).toContain("embedding.apiKey");
        expect(message).toContain('"off"');
    });

    test("local mode with modelPath → ok provider", async () => {
        const provider = await awaitOk(resolveEmbedder(baseConfig({ mode: "local", modelPath: "/some/model.gguf" })));
        expect(typeof provider.embed).toBe("function");
        expect(provider.dimensions).toBe(384);
    });

    test("local mode passes a configured dimensions through to the provider (a user's own GGUF width)", async () => {
        const provider = await awaitOk(resolveEmbedder(baseConfig({ mode: "local", modelPath: "/some/model.gguf", dimensions: 768 })));
        expect(provider.dimensions).toBe(768);
    });

    test("local mode without modelPath → err local_model_missing", () => {
        expect(resolveEmbedder(baseConfig({ mode: "local" }))._unsafeUnwrapErr().type).toBe("local_model_missing");
    });

    test("api-key mode with apiKey → ok provider at the text-embedding-3-small default width", async () => {
        const provider = await awaitOk(resolveEmbedder(baseConfig({ mode: "api-key", apiKey: "sk-test" })));
        expect(typeof provider.embed).toBe("function");
        expect(provider.dimensions).toBe(1536);
    });

    test("api-key mode passes a configured dimensions through to the provider", async () => {
        const provider = await awaitOk(resolveEmbedder(baseConfig({ mode: "api-key", apiKey: "sk-test", model: "custom-embedder", dimensions: 768 })));
        expect(provider.dimensions).toBe(768);
    });

    test("api-key mode without apiKey → err api_key_missing", () => {
        expect(resolveEmbedder(baseConfig({ mode: "api-key" }))._unsafeUnwrapErr().type).toBe("api_key_missing");
    });
});

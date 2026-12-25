import type { AgentSession, EmbeddingProvider, ProviderError } from "@inflexa-ai/harness";
import { err, ok, type Result } from "neverthrow";

/**
 * Embed one text and give the width of its vector. The provider refuses a width that it does not declare, and its error
 * names that width, thus a probe of a model with an unknown width reads it from there.
 */
export async function measureWidth(provider: EmbeddingProvider, session: AgentSession, signal?: AbortSignal): Promise<Result<number, ProviderError>> {
    return provider.embed(["inflexa embedding verification probe"], session, signal).match(
        (vectors): Result<number, ProviderError> => ok(vectors[0]?.length ?? 0),
        (e) => (e.type === "provider" && e.vectorWidth !== undefined ? ok(e.vectorWidth) : err(e)),
    );
}

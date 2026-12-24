import { describe, expect, it } from "bun:test";
import { errAsync, okAsync } from "neverthrow";

import { silentLogger } from "../../__tests__/setup/logger.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { AgentSession } from "../../auth/types.js";
import type { EmbeddingProvider } from "../../providers/types.js";
import { noteKeyOf } from "../../state/file-notes.js";
import { embedNotes, NOTE_EMBED_BATCH, textDigestOf, type NoteToEmbed } from "../embed-notes.js";

const session: AgentSession = {
    identity: { user: "u", org: "o" },
    scope: { kind: "analysis", analysisId: "a", projectId: "p" },
    provenance: { agentId: "t", callPath: ["t"] },
    auth: makeLocalAuth(),
};

function noteOf(path: string, text: string | null): NoteToEmbed {
    return { note: { target: "text", path, words: path }, text };
}

/** Embeds a text as its length, and refuses each request that holds a text of `refused`. */
function provider(refused: (text: string) => boolean): { readonly embedding: EmbeddingProvider; readonly requests: number[] } {
    const requests: number[] = [];
    return {
        requests,
        embedding: {
            dimensions: 1,
            embed: (texts) => {
                requests.push(texts.length);
                if (texts.some(refused)) return errAsync({ type: "provider", message: "refused", retryable: false });
                return okAsync(texts.map((text) => [text.length]));
            },
        },
    };
}

async function embeddingsOf(
    embedding: EmbeddingProvider,
    notes: readonly NoteToEmbed[],
    held?: ReadonlyMap<string, string>,
): Promise<(readonly number[] | null)[]> {
    const written: (readonly number[] | null)[] = [];
    for await (const page of embedNotes({ embedding, logger: silentLogger }, session, notes, held)) written.push(...page.map((write) => write.embedding));
    return written;
}

describe("embedNotes", () => {
    it("costs a refused text only its own embedding, and asks nothing for a note with no words", async () => {
        const { embedding, requests } = provider((text) => text === "bad");
        const embeddings = await embeddingsOf(embedding, [noteOf("a", "one"), noteOf("b", "bad"), noteOf("c", null), noteOf("d", "four")]);
        expect(embeddings).toEqual([[3], null, null, [4]]);
        expect(requests).toEqual([3, 1, 1, 1]);
    });

    it("sends no text of a held digest, and sends it again for another width of the vectors", async () => {
        const { embedding, requests } = provider(() => false);
        const note = noteOf("a", "one");
        const held = new Map([[noteKeyOf(note.note), textDigestOf(embedding, "one")]]);

        expect(await embeddingsOf(embedding, [note], held)).toEqual([null]);
        expect(requests).toEqual([]);
        expect(await embeddingsOf({ ...embedding, dimensions: 2 }, [note], held)).toEqual([[3]]);
    });

    it("asks a provider that is down for no page after the first", async () => {
        const { embedding, requests } = provider(() => true);
        const notes = Array.from({ length: 5 * NOTE_EMBED_BATCH }, (_, i) => noteOf(`p${i}`, `t${i}`));
        expect(await embeddingsOf(embedding, notes)).toEqual(notes.map(() => null));
        expect(requests).toHaveLength(NOTE_EMBED_BATCH + 1);
    });
});

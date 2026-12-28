/**
 * The embedding of the notes (project-file-index spec).
 *
 * The embedded text holds the words of an agent and the facts of the host, and no byte of a file but its header. An
 * embedding is optional: a note whose embedding failed has none, and a search finds its file by the path and the columns.
 */

import { createHash } from "node:crypto";

import type { AgentSession } from "../auth/types.js";
import type { FileNote } from "../contracts/file-notes.js";
import type { Logger } from "../lib/logger.js";
import type { EmbeddingProvider } from "../providers/types.js";
import { noteKeyOf, type NoteWrite, type ProfileNote, type StepNote } from "../state/file-notes.js";

/** `text` is `null` for a note with no words, which gets no embedding. */
export type NoteToEmbed<N extends StepNote | ProfileNote = StepNote | ProfileNote> = Pick<NoteWrite<N>, "note"> & { readonly text: string | null };

/**
 * Notes embedded in one request. The embeddings API refuses a request over 300,000 tokens, and one input can hold 8,191,
 * thus 32 full inputs still fit in one request.
 */
export const NOTE_EMBED_BATCH = 32;

/** The digest of an embedded text. It holds the dimensions, thus a provider of another width embeds each text again. */
export function textDigestOf({ dimensions }: EmbeddingProvider, text: string): string {
    return createHash("sha256").update(`${dimensions}\n${text}`).digest("hex");
}

/** The words of a note as one text, with its warning. */
export function noteText({ description, watchOut }: FileNote): string {
    return watchOut === undefined ? description : `${description} Watch out: ${watchOut}`;
}

/** The present parts of an embedded text. */
export function embeddedText(parts: readonly (string | null | undefined)[]): string {
    return parts.flatMap((part) => (part === null || part === undefined || part.trim() === "" ? [] : [part.trim()])).join(" | ");
}

/**
 * The notes with their embeddings, one page for each request. The page comes before the next request, thus a caller
 * writes it while no more than one page is in memory.
 *
 * A request that fails runs again note by note, thus a text that the provider refuses costs only its own embedding. When
 * each note of a page fails alone too, the provider is down, and the rest of the notes gets no request.
 *
 * `held` gives the digest of each stored note that has a vector. A note with an equal digest gets no request, and its
 * write holds no vector, thus the store keeps the vector that it has.
 */
export async function* embedNotes<N extends StepNote | ProfileNote>(
    deps: { readonly embedding: EmbeddingProvider; readonly logger: Logger },
    session: AgentSession,
    notes: readonly NoteToEmbed<N>[],
    held: ReadonlyMap<string, string> = new Map(),
): AsyncGenerator<NoteWrite<N>[]> {
    const vectorsOf = async (texts: readonly string[]): Promise<readonly (readonly number[])[] | string> => {
        const embedded = await deps.embedding.embed([...texts], session);
        if (embedded.isErr()) return embedded.error.message;
        return embedded.value.length === texts.length ? embedded.value : `the embedding gave ${embedded.value.length} vectors for ${texts.length} texts`;
    };
    let isDown = false;
    let failed = 0;
    for (let start = 0; start < notes.length; start += NOTE_EMBED_BATCH) {
        const batch = notes.slice(start, start + NOTE_EMBED_BATCH).map((entry) => {
            const textDigest = entry.text === null ? null : textDigestOf(deps.embedding, entry.text);
            return { ...entry, textDigest, isHeld: textDigest !== null && held.get(noteKeyOf(entry.note)) === textDigest };
        });
        const texts = batch.flatMap(({ text, isHeld }) => (text === null || isHeld ? [] : [text]));
        const vectors = new Map<string, readonly number[]>();
        if (texts.length > 0 && !isDown) {
            const together = await vectorsOf(texts);
            if (typeof together !== "string") for (const [index, vector] of together.entries()) vectors.set(texts[index] ?? "", vector);
            else {
                for (const text of texts) {
                    const alone = texts.length === 1 ? together : await vectorsOf([text]);
                    if (typeof alone === "string") deps.logger.warn("a note has no embedding", { textLength: text.length, reason: alone });
                    else if (alone[0] !== undefined) vectors.set(text, alone[0]);
                }
                isDown = texts.length > 1 && vectors.size === 0;
            }
        }
        yield batch.map(({ text, isHeld, ...write }) => {
            const embedding = text === null || isHeld ? null : (vectors.get(text) ?? null);
            if (text !== null && !isHeld && embedding === null) failed++;
            return { ...write, embedding };
        });
    }
    if (failed > 0) deps.logger.warn("notes landed with no embedding", { failed, notes: notes.length });
}

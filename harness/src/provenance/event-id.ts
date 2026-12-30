/** The names of the facts in a provenance log. An entry is permanent, thus the form of each name here is permanent too. */

import { createHash } from "node:crypto";

import type { Unmarked } from "@inflexa-ai/prov-kernel/types";

/**
 * `JSON.stringify` gives the RFC 8785 text of these values. An object is not one of them, because RFC 8785 sorts its fields. A text
 * with the mark of a `ProvText` is not one either, because a reader who guesses it could find it in the name.
 */
export type Named = Unmarked | null | readonly Named[];

/** The SHA-256, in lowercase hex, of the RFC 8785 text of the list of the values. A lone surrogate has a text too, thus each list has a hash. */
export function hashOf(...values: readonly Named[]): string {
    return createHash("sha256").update(JSON.stringify(values), "utf8").digest("hex");
}

/** The members in the order of their RFC 8785 texts by UTF-16 code units, each one time. */
export function setOf(members: readonly Named[]): Named {
    const byText = new Map(members.map((member) => [JSON.stringify(member), member]));
    return [...byText.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, member]) => member);
}

/**
 * An id of a run or of a thread in a readable name. The log refuses a text above 256 bytes and a control character, thus each
 * other id becomes its hash. No readable id has the character `#`, thus no id is equal to the hash of another one.
 */
export function idText(id: Unmarked): string {
    // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the published form of an id in an `eventId`: these characters, and at most 100 of them.
    return /^[A-Za-z0-9_-]{1,100}$/.test(id) ? id : `#${hashOf(id)}`;
}

/** Where a tool call was made. A model provider makes the call id, and it is unique in one agent loop only. */
export type CallPlace =
    | { readonly runId: string; readonly stepId: string; readonly callId: string }
    /** `turnId` is the workflow of the loop. For a sub-agent, it is the own workflow of the sub-agent. */
    | { readonly turnId: string; readonly stepId?: undefined; readonly callId: string };

/** The key of a tool call: the name of its activity in the kernel, and the first part of its `eventId`s. */
export function callKeyOf(place: CallPlace): string {
    return place.stepId === undefined ? hashOf(place.turnId, place.callId) : hashOf(place.runId, place.stepId, place.callId);
}

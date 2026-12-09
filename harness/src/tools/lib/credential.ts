/**
 * The credential of a connector slot, as a tool reads it. A tool reads its key at each call, thus a key that the owner
 * sets or changes reaches the next call, and a key never stays in the definition of an agent.
 */

import { CredentialRefused } from "../../catalog/sign-in.js";

/** The value of a credential slot at the call, or `undefined` when the owner has none. */
export type CredentialRead = () => Promise<string | undefined>;

/**
 * The value of a required slot at the call. A slot with no value refuses the credential of the work: the work pauses
 * until the owner sets a key, and a resume calls the tool again.
 */
export function requiredCredential(read: CredentialRead, slot: string): () => Promise<string> {
    return async () => {
        const value = await read();
        if (value === undefined || value.length === 0) throw new CredentialRefused(`the credential slot ${slot} has no value`);
        return value;
    };
}

import { createHmac, timingSafeEqual } from "node:crypto";

/** The route on which the local server proves itself. It needs no credential, because the client asks before it sends one. */
export const SERVER_PROOF_PATH = "/api/v1/server/proof";

/**
 * The proof that a listener on `port` holds `token`, the secret of the discovery file: an HMAC over the nonce of the
 * client. The port is in it, thus a program on a different port cannot pass on the answer of the server.
 */
export function serverProof(token: string, port: number, nonce: string): string {
    return createHmac("sha256", token).update(`inflexa server proof\n${port}\n${nonce}`).digest("hex");
}

/** Whether `given` is the {@link serverProof} of the three values, in constant time. */
export function isServerProof(given: string, token: string, port: number, nonce: string): boolean {
    const presented = Buffer.from(given);
    const expected = Buffer.from(serverProof(token, port, nonce));
    return presented.length === expected.length && timingSafeEqual(presented, expected);
}

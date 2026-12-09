/**
 * The sign-in that a host credential needs. A host throws `SignInRequired` from the `token()` of an MCP `AuthProvider`
 * when the sign-in is absent or cannot refresh. The harness
 * then removes the tools for an agent that a person answers, and pauses the work of an agent with no person.
 */

import type { CredentialOwnerLevel, CredentialTarget } from "../contracts/chat-parts.js";

export class SignInRequired extends Error {
    override readonly name = "SignInRequired";
    /** The credential that needs the sign-in, when the host knows it. Absent: the harness names the server. */
    readonly target?: CredentialTarget;
    /** Whose sign-in it is, when the host knows it. Absent: the owner of the catalog. */
    readonly owner?: CredentialOwnerLevel;

    constructor(detail: { readonly target?: CredentialTarget; readonly owner?: CredentialOwnerLevel; readonly message?: string } = {}) {
        super(detail.message ?? "the sign-in is absent or expired");
        this.target = detail.target;
        this.owner = detail.owner;
    }
}

/**
 * The host refused its own credential for the work: the passport or the mandate of the session. A host throws it from
 * a read of a catalog or from the `token()` of an MCP server. The work pauses with the cause `credential`, and a
 * resume with a new credential builds again.
 */
export class CredentialRefused extends Error {
    override readonly name = "CredentialRefused";

    constructor(message = "the host refused the credential of the work") {
        super(message);
    }
}

/** A credential of an agent that needs a sign-in, with whose sign-in it is when the host named it. */
export type SignInNeed = { readonly target: CredentialTarget; readonly owner?: CredentialOwnerLevel };

/** An attached credential of an agent with no person needs a sign-in. The work pauses with the cause `credential`. */
export class CredentialSignInNeeded extends Error {
    override readonly name = "CredentialSignInNeeded";

    constructor(
        readonly target: CredentialTarget,
        readonly owner: CredentialOwnerLevel,
    ) {
        super(`a sign-in is necessary for the MCP server ${target.url}`);
    }
}

/**
 * The sign-in that a host credential needs. A host throws `SignInRequired` from the `token()` of an MCP `AuthProvider`
 * when the sign-in is absent or cannot refresh. The harness
 * then removes the tools for an agent that a person answers, and pauses the work of an agent with no person.
 */

import type { CredentialOwnerLevel, CredentialTarget } from "../contracts/chat-parts.js";
import { errorMessageOf, errorNameOf } from "../lib/thrown.js";

export class SignInRequired extends Error {
    override readonly name = "SignInRequired";
    /** The credential that needs the sign-in, when the host knows it. Absent: the harness names the server. */
    readonly target?: CredentialTarget;
    /** Whose sign-in it is, when the host knows it. Absent: the level of the owner of the catalog. */
    readonly owner?: CredentialOwnerLevel;

    constructor(detail: { readonly target?: CredentialTarget; readonly owner?: CredentialOwnerLevel; readonly message?: string } = {}) {
        super(detail.message ?? "the sign-in is absent or expired");
        this.target = detail.target;
        this.owner = detail.owner;
    }
}

/**
 * The host refused its own credential for the work: the passport or the mandate of the session. A host throws it from
 * a read of a catalog or from the `token()` of an MCP server, also for a credential that `RunAuthorizer.suspend`
 * suspended. The work pauses with the cause `credential`, and a resume with a new credential builds again. A recovered
 * workflow of a paused run waits for the resume, and so does work that starts during the pause.
 */
export class CredentialRefused extends Error {
    override readonly name = "CredentialRefused";

    constructor(message = "the host refused the credential of the work", options?: ErrorOptions) {
        super(message, options);
    }
}

/**
 * A service of the host does not answer, and time repairs it. A host throws it from a read of a catalog, from the
 * `token()` of an MCP server, from `ResolveProjectView`, from `credentialFor`, or from `onTurnStarted`. The work waits with the cause `outage` and tries again by
 * itself. A credential that a person must repair is a `CredentialRefused`, never this error.
 */
export class HostOutage extends Error {
    override readonly name = "HostOutage";

    constructor(message = "a service of the host does not answer", options?: ErrorOptions) {
        super(message, options);
    }
}

/** The failures of the host that work waits for. */
export type HostFailure = CredentialRefused | HostOutage;

/**
 * The failure of the host in a thrown value, or `undefined` for each other failure. The name decides too, and not only
 * the class: a replay of DBOS gives a recorded error back as a plain `Error` with its name.
 */
export function hostFailureOf(thrown: unknown): HostFailure | undefined {
    if (thrown instanceof CredentialRefused || thrown instanceof HostOutage) return thrown;
    switch (errorNameOf(thrown)) {
        case "CredentialRefused":
            return new CredentialRefused(errorMessageOf(thrown), { cause: thrown });
        case "HostOutage":
            return new HostOutage(errorMessageOf(thrown), { cause: thrown });
        default:
            return undefined;
    }
}

/** An attached credential of an agent that needs a sign-in, and whose sign-in it is. */
export type SignInNeed = { readonly target: CredentialTarget; readonly owner: CredentialOwnerLevel };

/**
 * The build of an agent: the agent, or the first attached credential that needs a sign-in. Only an agent that no
 * person answers gives a need. An agent that a person answers gets its tools without the servers that need a sign-in.
 */
export type AgentBuild<T> = { readonly agent: T } | { readonly need: SignInNeed };

/** An attached credential of an agent with no person needs a sign-in. The work pauses with the cause `sign-in`. */
export class CredentialSignInNeeded extends Error {
    override readonly name = "CredentialSignInNeeded";

    constructor(readonly need: SignInNeed) {
        super(`a sign-in is necessary for the MCP server ${need.target.url}`);
    }
}

/** The agent of a build that cannot pause: a need fails the build. */
export function agentOrThrow<T>(build: AgentBuild<T>): T {
    if ("need" in build) throw new CredentialSignInNeeded(build.need);
    return build.agent;
}

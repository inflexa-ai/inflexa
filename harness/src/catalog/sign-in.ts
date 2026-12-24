/**
 * The sign-in that a host credential needs. A host throws `SignInRequired` from the `token()` of an MCP `AuthProvider`
 * when the sign-in is absent or cannot refresh. The harness
 * then removes the tools for an agent that a person answers, and pauses the work of an agent with no person.
 */

import { z } from "zod";

import type { CredentialOwnerLevel, CredentialTarget } from "../contracts/chat-parts.js";
import { outageCodeOf } from "../lib/hooks.js";
import { errorMessageOf, errorNameOf, findInCauseChain } from "../lib/thrown.js";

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
 * `token()` of an MCP server, from `ResolveProjectView`, from `credentialFor`, or from `onTurnStarted`. The work waits with the cause `host`
 * and the code, and it tries again by itself. The message is for the log only, because it can name an address. A credential that a person must repair is a `CredentialRefused`, never this error.
 */
export class HostOutage extends Error {
    override readonly name = "HostOutage";
    /** Which service does not answer, for the apps. The harness never reads it. */
    readonly code: string;

    constructor(message = "a service of the host does not answer", options: ErrorOptions & { readonly code?: string } = {}) {
        const { code, ...errorOptions } = options;
        super(message, errorOptions);
        this.code = outageCodeOf(code);
    }
}

/**
 * The host refused the access of a sandbox command (`ConfirmAccess`). With `suspend`, the work pauses with the cause `host`
 * and the reason. Else the work fails. The message holds no reason, because a failed profile shows its message.
 */
export class AccessRefused extends Error {
    override readonly name = "AccessRefused";

    constructor(
        readonly reason: string,
        readonly suspend: boolean,
        options?: ErrorOptions,
    ) {
        super("the host refused the access of a command", options);
    }
}

/** An `AccessRefused` as DBOS gives it back from the record of a failed step. */
const RecordedRefusalSchema = z.object({ name: z.literal("AccessRefused"), reason: z.string(), suspend: z.boolean() });

/** The failures of the host that work waits for. */
export type HostFailure = CredentialRefused | HostOutage;

/**
 * The failure of the host in a thrown value or in its causes, or `undefined` for each other failure. A file store of the
 * host gives its failure as the cause of a file error. The name decides too, and not only the class: a replay of DBOS
 * gives a recorded error back as a plain `Error` with its name.
 */
export function hostFailureOf(thrown: unknown): HostFailure | undefined {
    return findInCauseChain(thrown, hostFailureIn);
}

function hostFailureIn(link: object): HostFailure | undefined {
    if (link instanceof CredentialRefused || link instanceof HostOutage) return link;
    switch (errorNameOf(link)) {
        case "CredentialRefused":
            return new CredentialRefused(errorMessageOf(link), { cause: link });
        case "HostOutage":
            return new HostOutage(errorMessageOf(link), { cause: link, code: "code" in link ? outageCodeOf(link.code) : undefined });
        default:
            return undefined;
    }
}

/**
 * The failure of the host that ends the series of a loop, and that no tool gives as its result: each {@link HostFailure},
 * and a refused access of a command. The model must not read a refusal and go on.
 */
export function fatalHostFailureOf(thrown: unknown): HostFailure | AccessRefused | undefined {
    return findInCauseChain<HostFailure | AccessRefused>(thrown, (link) => {
        if (link instanceof AccessRefused) return link;
        const recorded = RecordedRefusalSchema.safeParse(link);
        return recorded.success ? new AccessRefused(recorded.data.reason, recorded.data.suspend, { cause: link }) : hostFailureIn(link);
    });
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

/**
 * Request identity — typed value objects and the two lifetime-typed bundles.
 *
 * Per-request identity is decomposed into small immutable value objects
 * `Identity`, `Scope`, `Credential`, `Provenance`, `RunFrame` plus an opaque
 * `auth` capability (`AuthContext`), instead of the old flat `Session`
 * grab-bag. `Identity` carries who acts (`user` and `org`, both `"local"` on
 * local hosts). The `auth` capability is the sole carrier of credential behind
 * a session — there is no top-level `credential` field. Optional
 * concerns are whole present-or-absent sub-objects: a `RunFrame` exists or it
 * doesn't; a `Credential` is an opaque bearer capability — never a nullable
 * field. Its concrete shape is a managed refinement; the harness never inspects it.
 *
 * Two bundles compose those objects with honest lifetimes:
 *   - `RequestSession` — the live HTTP door. No RunFrame; never JSON-serialized
 *     into durable state.
 *   - `RunSession` — durable, JSON-serializable. Carries a `RunFrame`; minted
 *     only at the run-authorization seam.
 *
 * Neither bundle carries request headers — a provider gets them at the call
 * site from the optional request headers hook of the host (see
 * `providers/request-headers.ts`).
 */

/** Who the request is. Always complete; local hosts set both `user` and `org` to `"local"`. */
export type Identity = {
    readonly user: string;
    readonly org: string;
};

/**
 * What the request operates on. It owns its resource coordinates
 * (`scopeResource`) and the workload id (`scopeWorkloadId`) used for
 * attribution. The work of an analysis names its project; the profile of an
 * index root belongs to no analysis and to no project.
 */
export type Scope = AnalysisScope | IndexRootScope;

export type AnalysisScope = {
    readonly kind: "analysis";
    readonly analysisId: string;
    readonly projectId: string;
    readonly threadId?: string;
};

export type IndexRootScope = {
    readonly kind: "index_root";
    readonly indexRootId: string;
};

/** What a person reads with no analysis open. No work runs in it, thus it is no {@link Scope}. */
export type ProjectScope = { readonly kind: "project"; readonly projectId: string };

/** The scope of a read, and of the embedding of a search. */
export type ReadScope = Scope | ProjectScope;

declare const CRED_BRAND: unique symbol;

/**
 * Opaque bearer credential. The harness forwards it through the loop, providers, and
 * tools but NEVER inspects it — it has no readable fields. Only managed seam
 * adapters downcast it to their concrete realization, at a single contained
 * cast per reader. The optional phantom brand keeps the harness from reading any field
 * off it while still letting a concrete managed credential satisfy it
 * structurally.
 */
export type Credential = {
    readonly [CRED_BRAND]?: never;
};

/**
 * The agent call chain at the point of a call. Read-only provenance —
 * events, logs, and OTel spans read it; control flow MUST NOT branch on it.
 */
export type Provenance = {
    readonly agentId: string;
    readonly callPath: readonly string[];
};

/** Present only inside a workflow run. */
export type RunFrame = {
    readonly runId: string;
    readonly stepId?: string;
};

// ── Scope coordinate derivation ─────────────────────────────────────

/** Canonical resource coordinates a `Scope` resolves to. */
export type ResourceCoordinates = {
    readonly resourceType: "analysis" | "index_root";
    readonly resourceId: string;
};

/** Derive the `{ resourceType, resourceId }` a scope resolves through: the analysis, or the index root of a profile. */
export function scopeResource(scope: Scope): ResourceCoordinates {
    return scope.kind === "analysis"
        ? { resourceType: "analysis", resourceId: scope.analysisId }
        : { resourceType: "index_root", resourceId: scope.indexRootId };
}

/** The value stamped into the workload tag — the workload id for this scope. */
export function scopeWorkloadId(scope: Scope): string {
    return scopeResource(scope).resourceId;
}

/**
 * The analysis scope of work that only an analysis holds: a chat turn, a run, a plan, a report. An index root scope
 * reaches no such path, thus an index root scope here is a defect of the caller, and it throws.
 */
export function analysisScopeOf(scope: Scope): AnalysisScope {
    if (scope.kind !== "analysis") throw new Error(`this path runs only in an analysis scope, and the scope is the index root ${scope.indexRootId}`);
    return scope;
}

// ── Opaque inward auth capability ───────────────────────────────────

declare const AUTH_BRAND: unique symbol;

/**
 * The opaque inward auth capability carried by every session. The harness forwards it
 * through the loop, providers, and tools but NEVER inspects it — it has no
 * readable fields. Only managed seam adapters downcast it to their concrete
 * realization (`ManagedAuthContext = { credential, orgId }` in
 * `auth-context.ts`), at a single contained cast per adapter. OSS supplies a
 * trivial value. The optional phantom brand keeps the harness from reading any field
 * off it while still letting a managed `{ credential, orgId }` literal satisfy
 * it structurally.
 */
export type AuthContext = {
    readonly [AUTH_BRAND]?: never;
};

// ── Session bundles ─────────────────────────────────────────────────

/**
 * The session view the agent loop, the provider seam, and tools accept —
 * the union of what every layer below the HTTP door actually reads. The
 * session is a conduit: `runLoop` forwards it to the provider and into each
 * tool; tools forward it to `embed` and into nested `runLoop`s. The deepest
 * consumer is the provider, which reads every field, so the conduit type is
 * "all fields, generalized to what's read" — `credential` widened to the
 * opaque `Credential` (nothing in the harness branches on the concrete shape),
 * `runFrame` optional (only a host hook reads it).
 *
 * Both bundles satisfy this: a `RequestSession` (no RunFrame) and a
 * `RunSession` (with RunFrame) are each structurally assignable, so the
 * same agent loop runs under a live request and inside a durable workflow.
 */
export type AgentSession = {
    readonly identity: Identity;
    readonly scope: Scope;
    readonly provenance: Provenance;
    readonly runFrame?: RunFrame;
    /**
     * Opaque inward auth capability — the ONLY auth the harness conduit carries.
     * The harness forwards it but never inspects it; managed adapters downcast it via
     * `getAuth`. The sole source of credential behind a session.
     */
    readonly auth: AuthContext;
};

/**
 * The live HTTP door. No `RunFrame` — `runId`/`stepId` are unrepresentable
 * until async work is authorized. SHALL NOT be JSON-serialized into durable
 * state.
 */
export type RequestSession = {
    readonly identity: Identity;
    readonly scope: Scope;
    readonly provenance: Provenance;
    readonly auth: AuthContext;
};

/**
 * The durable, JSON-serializable bundle. Carries a `RunFrame`. Constructed
 * solely at the run-authorization seam.
 */
export type RunSession = {
    readonly identity: Identity;
    readonly scope: Scope;
    readonly provenance: Provenance;
    readonly runFrame: RunFrame;
    readonly auth: AuthContext;
};

/**
 * The session of a sandbox spawn. A sandbox takes its analysis id, its run id,
 * and its step id from this session.
 */
export type SpawnSession = RunSession & {
    readonly runFrame: RunFrame & { readonly stepId: string };
};

/**
 * The minimal session view that a host hook reads. Both bundles satisfy it;
 * `runFrame` is present only on a `RunSession`, so a hook that gets a
 * `RequestSession` sees no run or step.
 */
export type HookSessionView = {
    readonly identity: Identity;
    readonly scope: Scope;
    readonly provenance: Provenance;
    readonly runFrame?: RunFrame;
};

/**
 * The session that the request headers hook gets: the hook view plus the
 * opaque `auth`, which a host realization downcasts to reach its credential.
 * `AgentSession` structurally satisfies it. The scope is a project only for
 * the embedding of a search with no analysis.
 */
export type ResolvableSession = Omit<HookSessionView, "scope"> & {
    readonly scope: ReadScope;
    readonly auth: AuthContext;
};

/**
 * Derive a child session for a sub-agent call — provenance only. Sets the
 * child `agentId` and appends it to `callPath`, leaving identity, scope, and
 * auth untouched. Works on either bundle (the input type is preserved).
 */
export function forSubAgent<S extends { readonly provenance: Provenance }>(session: S, agentId: string): S {
    return {
        ...session,
        provenance: {
            agentId,
            callPath: [...session.provenance.callPath, agentId],
        },
    };
}

/**
 * Derive a child `RunSession` for a sandbox step — pure value derivation.
 * Sets `runFrame.stepId`; identity, scope, auth, and provenance are
 * unchanged. Used by parents when computing child workflow input, and by a
 * spawn path that names the step of its sandbox.
 */
export function forStep(parent: RunSession, stepId: string): SpawnSession {
    return {
        ...parent,
        runFrame: { runId: parent.runFrame.runId, stepId },
    };
}

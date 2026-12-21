/**
 * RunAuthorizer — run authorization at the async edge.
 *
 * Every async edge that starts durable work (`execute_analysis`,
 * data-profile) must turn the caller's opaque auth into a durable `RunSession`
 * before dispatching a workflow. That turning is the ONE place the credential
 * kind matters (a live caller credential → create a run credential; a run
 * credential handed over by the caller → take it) — so it lives in this
 * interface, not in the harness tools. Either way the work owns the credential.
 * An OSS impl issues a local `RunSession` with no host call and nothing to
 * revoke. The harness's tools depend only on this interface and never read a
 * credential.
 *
 * Mirrors `SessionPagePublisher`: a narrow interface in the harness, the managed
 * realization injected at the composition root.
 */

import type { ResultAsync } from "neverthrow";

import type { AuthContext, Provenance, RunFrame, RunSession, Scope } from "../auth/types.js";
import type { GateFailure, NoticeFailure } from "../lib/hooks.js";

/**
 * Locates a run credential when no `RunSession` exists: the persisted
 * mandate id from `cortex_runs` plus the revoking caller's opaque `auth` — the
 * sole carrier of credential/org behind a session, downcast only by managed
 * realizations.
 */
export type RevokeByMandateRef = {
    readonly mandateId: string; // oss-core-managed-ok: run-mandate ledger (nullable; OSS leaves null)
    readonly auth: AuthContext;
};

/** What an async edge knows when it authorizes a run: the opaque caller auth,
 * the scope + provenance to stamp on the run, and the run frame to mint for. */
export type AuthorizeRunInput = {
    readonly auth: AuthContext;
    readonly scope: Scope;
    readonly provenance: Provenance;
    readonly frame: RunFrame;
    /**
     * The version ids that the snapshot of a run pins: each skill version of its agents and each template version, once
     * each, sorted. A launch of a plan gives it, also when it is empty. Work with no snapshot, for example a data
     * profile, gives none.
     */
    readonly pinnedVersionIds?: readonly string[];
    /**
     * The token of this dispatch of a plan run. Each reservation of the run writes a new one, thus a late dispatcher
     * holds a stale token. A realization that records the mandate reference of the run writes it with `setRunMandate`
     * and this token. When that write gives `false`, a newer dispatch holds the run: revoke the mandate and refuse.
     * Work with no run row, for example a data profile, gives none.
     */
    readonly dispatchToken?: string;
};

/**
 * Authorize durable work at the async edge. `authorize` produces the durable
 * `RunSession`. The terminal path of the work revokes the mandate that the work
 * holds, whoever created it; a realization with no mandate does nothing in
 * `revoke`.
 *
 * The `RunSession` is a durable reference to the run credential, not a
 * time-bound secret: the work has no time limit, and a pause can last days. A
 * realization resolves the reference to a short-lived credential where it
 * calls its host, and `suspend` and `renew` follow the pause of the work.
 */
export type RunAuthorizer = {
    authorize(input: AuthorizeRunInput): ResultAsync<RunSession, GateFailure>;
    revoke(runSession: RunSession, reason: string): ResultAsync<void, NoticeFailure>;
    /**
     * Out-of-band revocation for paths holding no `RunSession`. Normal
     * terminal paths use `revoke(runSession, reason)` under the run
     * credential; `revokeByMandateId` covers external cancellation, where only
     * the reference on `cortex_runs` survives. Local/OSS authorizers no-op —
     * they record no reference.
     *
     * The credential behind `ref.auth` can be revoked already: a run dispatch
     * that a newer one replaced revokes the mandate on the run row with its own
     * credential, and the newer dispatch can have revoked that one. A host must
     * then stop the mandate under its own identity. Otherwise one unused
     * mandate stays active; no second workflow starts under the run id.
     *
     * A mandate that is stopped already gives `ok`. A new dispatch of a run
     * repeats the revoke of the mandate that it replaces, and it starts only
     * after an `ok`.
     */
    revokeByMandateId(ref: RevokeByMandateRef, reason: string): ResultAsync<void, NoticeFailure>; // oss-core-managed-ok
    /**
     * The work paused and waits for a person: stop the run credential until a
     * renewal. A notice — the work waits whatever the outcome. A wait that only
     * a timer ends does not suspend, because no person resumes it.
     */
    suspend(runSession: RunSession, reason: string): ResultAsync<void, NoticeFailure>;
    /**
     * A person resumes paused work: renew the run credential under the opaque
     * `auth` of that person. A gate — a refusal keeps the work paused and sends
     * no resume.
     */
    renew(runSession: RunSession, auth: AuthContext): ResultAsync<void, GateFailure>;
};

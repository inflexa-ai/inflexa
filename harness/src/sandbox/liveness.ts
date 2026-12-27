/**
 * Liveness escalation of the exec poll loop (the harness-sandbox-exec spec,
 * "sustained unavailability escalates to a liveness probe").
 *
 * The poll loop observes the raw unreachability signal (consecutive
 * `unavailable` poll outcomes) but never adjudicates it itself — poll
 * failures conflate "unreachable" with "unknown execId / non-200". The
 * backend inspect (`SandboxClient.isAlive`) is the sole arbiter of dead
 * versus live-but-slow, invoked through {@link probeLiveness} once
 * {@link createEscalationPolicy} arms.
 */

import { errorMessageOf } from "../lib/thrown.js";
import { textOf } from "../lib/unknown-text.js";
import type { ExecResult, SandboxLimit, SandboxLiveness, SandboxRef } from "./types.js";

/**
 * Consecutive `unavailable` polls tolerated before probing. On the fast poll
 * cadence (~1.5 s) this is seconds of silence before the first probe — a dead
 * container refuses connections instantly, so a spurious probe against a
 * healthy-but-quiet machine is rare, cheap (one backend inspect), and safe
 * (an `alive` verdict just resumes polling).
 */
export const PROBE_AFTER_UNAVAILABLE_POLLS = 4;

export type PollLivenessOutcome = "ok" | "unavailable";

export type ProbeVerdict =
    | { readonly kind: "dead"; readonly passedLimit?: SandboxLimit }
    | { readonly kind: "alive" }
    | { readonly kind: "inconclusive"; readonly detail: string };

/**
 * The consecutive-unavailable counter: `unavailable` increments, `ok` resets,
 * and crossing `threshold` arms one probe and re-arms from zero.
 */
export function createEscalationPolicy(threshold: number = PROBE_AFTER_UNAVAILABLE_POLLS): {
    /** Record a poll outcome; true means "run the probe now". */
    onPoll(outcome: PollLivenessOutcome): boolean;
} {
    let consecutiveUnavailable = 0;
    return {
        onPoll(outcome: PollLivenessOutcome): boolean {
            if (outcome === "ok") {
                consecutiveUnavailable = 0;
                return false;
            }
            consecutiveUnavailable += 1;
            if (consecutiveUnavailable < threshold) return false;
            consecutiveUnavailable = 0;
            return true;
        },
    };
}

/**
 * Run the backend inspect and collapse it to a three-valued verdict. Never
 * throws: `isAlive` throws on transient backend API errors by contract, but
 * inside the poll loop a failed probe is not a failed exec — the same
 * discipline as a failed poll — so a throw maps to `inconclusive` and the
 * caller resumes polling.
 */
export async function probeLiveness(isAlive: (ref: SandboxRef) => Promise<SandboxLiveness>, ref: SandboxRef): Promise<ProbeVerdict> {
    let liveness: SandboxLiveness;
    try {
        liveness = await isAlive(ref);
    } catch (cause) {
        return { kind: "inconclusive", detail: errorMessageOf(cause) ?? textOf(cause) };
    }
    return liveness.alive ? { kind: "alive" } : { kind: "dead", passedLimit: liveness.passedLimit };
}

/**
 * The closed set of reasons a synthetic failure carries. `sandbox-replaced`: a new machine of the lease found the
 * exec cut by the end of the earlier machine. `sandbox-no-exec-token`: the machine has no exec token, thus the
 * command did not run, and the lease replaces the machine.
 */
export type SyntheticFailureReason = "sandbox-oom-killed" | "sandbox-disk-full" | "sandbox-dead" | "sandbox-replaced" | "sandbox-no-exec-token";

/**
 * A machine that passed a limit gets its own reason, so the step failure
 * names the limit, not a mystery death.
 */
export function syntheticFailureReason(passedLimit: SandboxLimit | undefined): SyntheticFailureReason {
    if (passedLimit === undefined) return "sandbox-dead";
    return passedLimit === "memory" ? "sandbox-oom-killed" : "sandbox-disk-full";
}

/** The synthetic-failure `ExecResult` for an exec whose machine died under it. */
export function syntheticFailureResult(execId: string, reason: string): ExecResult {
    return {
        execId,
        exitCode: null,
        stdout: "",
        stderr: "",
        durationMs: null,
        timedOut: false,
        syntheticFailure: { reason },
    };
}

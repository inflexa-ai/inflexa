import { err, ok, type Result } from "neverthrow";

import { describeCause } from "../../lib/cause.ts";
import { deleteLicenseKey } from "../license/store.ts";
import {
    deleteAuth,
    describeAuthError,
    hasAuthTempFiles,
    loadAuth,
    resolveAuth0Config,
    revokeRefreshToken,
    sweepAuthTempFiles,
    type StoredAuth,
    withRefreshLock,
} from "./auth.ts";

/** What a sign-out did. A warning is a revocation that did not happen: the local sign-out still happened, unless `signIn` is `kept`. */
export type SignOutOutcome = {
    readonly keyDeleted: boolean;
    /** `absent`: no sign-in was stored. `kept`: the sign-in could not go, and a failure says why. */
    readonly signIn: "absent" | "deleted" | "kept";
    readonly warnings: readonly string[];
};

/** Why a sign-out left a file behind: one message for each file that stayed, and what the sign-out did all the same. */
export type SignOutError = { readonly failures: readonly string[]; readonly outcome: SignOutOutcome };

/**
 * Delete the license key of Inflexa Pro, revoke the refresh token at Auth0, and delete the stored sign-in. The
 * revocation is best-effort: a failure is a warning, and the local sign-out still happens. An unreadable token file
 * has nothing to revoke and is deleted. The command `inflexa auth logout` and the sign-out route share it.
 *
 * The load, the revocation, and the delete hold the refresh lock. Thus a refresh that is in progress saves its rotated
 * tokens before the load, and the revocation reaches the current token. A sign-out that cannot take the lock keeps the
 * sign-in: a delete without the lock lets that refresh write the sign-in back.
 */
export async function deleteStoredSignIn(): Promise<Result<SignOutOutcome, SignOutError>> {
    // Each file goes apart from the other: a key that cannot go does not keep the sign-in, and the opposite.
    const failures: string[] = [];
    const keyDeleted = deleteLicenseKey().match(
        (deleted) => deleted,
        (error) => {
            failures.push(`Could not delete the license key: ${describeCause(error.cause)}`);
            return false;
        },
    );

    const warnings: string[] = [];
    // No file and no leftover temp file needs no lock (and makes no config folder).
    const probe = loadStoredSignIn() === "absent" ? hasAuthTempFiles() : ok(true);
    let signIn: SignOutOutcome["signIn"];
    if (probe.isErr()) {
        failures.push(describeAuthError(probe.error));
        signIn = "kept";
    } else {
        signIn = probe.value ? await revokeAndDelete(warnings, failures) : "absent";
    }
    const outcome: SignOutOutcome = { keyDeleted, signIn, warnings };
    return failures.length > 0 ? err({ failures, outcome }) : ok(outcome);
}

function loadStoredSignIn(): StoredAuth | "absent" | "unreadable" {
    return loadAuth().match(
        (value): StoredAuth | "absent" | "unreadable" => value,
        (error) => (error.type === "not_authenticated" ? "absent" : "unreadable"),
    );
}

/** Load, revoke, and delete the stored sign-in under the refresh lock. A revocation that failed goes to `warnings`, and a file that stayed goes to `failures`. */
async function revokeAndDelete(warnings: string[], failures: string[]): Promise<SignOutOutcome["signIn"]> {
    const locked = await withRefreshLock(async (lock): Promise<SignOutOutcome["signIn"]> => {
        const loaded = loadStoredSignIn();
        if (loaded === "absent") {
            const swept = sweepAuthTempFiles(lock);
            if (swept.isErr()) {
                failures.push(describeAuthError(swept.error));
                return "kept";
            }
            return "absent";
        }
        if (loaded !== "unreadable") {
            const config = resolveAuth0Config().unwrapOr(null);
            if (config === null) {
                warnings.push("Auth0 configuration is not set; skipping server-side revocation.");
            } else {
                const revoked = await revokeRefreshToken(config, loaded.refreshToken);
                if (revoked.isErr()) warnings.push(describeAuthError(revoked.error));
            }
        }
        const removed = deleteAuth(lock);
        if (removed.isErr()) {
            failures.push(describeAuthError(removed.error));
            return loadStoredSignIn() === "absent" ? "deleted" : "kept";
        }
        return "deleted";
    });
    return locked.match(
        (state) => state,
        (error): SignOutOutcome["signIn"] => {
            failures.push(
                error.type === "timed_out"
                    ? "Could not sign out: a different inflexa process holds the lock of the sign-in. Try again."
                    : `Could not sign out: could not make the lock of the sign-in: ${describeCause(error.cause)}`,
            );
            return "kept";
        },
    );
}

/** `inflexa auth logout`: revoke and delete the sign-in, and delete the license key of Inflexa Pro. */
export async function logout(): Promise<void> {
    const signedOut = await deleteStoredSignIn();
    // A file that stayed does not undo the part of the sign-out that happened, thus the person reads both.
    const outcome = signedOut.isOk() ? signedOut.value : signedOut.error.outcome;
    if (signedOut.isErr()) {
        for (const failure of signedOut.error.failures) console.error(`  ${failure}`);
        process.exitCode = 1;
    }
    if (outcome.keyDeleted) console.log("  Deleted the license key of Inflexa Pro.");
    if (outcome.signIn === "absent") {
        console.log("  No one is logged in.");
        return;
    }
    for (const warning of outcome.warnings) console.warn(`  Warning: ${warning}`);
    if (outcome.signIn === "deleted") console.log("  Logged out.");
}

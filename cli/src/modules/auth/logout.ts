import { err, ok, type Result } from "neverthrow";

import { describeCause } from "../../lib/cause.ts";
import { deleteLicenseKey } from "../license/store.ts";
import { deleteAuth, describeAuthError, loadAuth, resolveAuth0Config, revokeRefreshToken, type StoredAuth } from "./auth.ts";

/** What a sign-out did. A warning is a revocation that did not happen: the local sign-out still happened. */
export type SignOutOutcome = {
    readonly keyDeleted: boolean;
    /** False when no sign-in was stored. */
    readonly signedIn: boolean;
    readonly warnings: readonly string[];
};

/** Why a sign-out left a file behind: one message for each file that stayed, and what the sign-out did all the same. */
export type SignOutError = { readonly failures: readonly string[]; readonly outcome: SignOutOutcome };

/**
 * Delete the license key of Inflexa Pro, revoke the refresh token at Auth0, and delete the stored sign-in. The
 * revocation is best-effort: a failure is a warning, and the local sign-out still happens. An unreadable token file
 * has nothing to revoke and is deleted. The command `inflexa auth logout` and the sign-out route share it.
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

    const loaded = loadAuth().match(
        (value): StoredAuth | "absent" | "unreadable" => value,
        (error) => (error.type === "not_authenticated" ? "absent" : "unreadable"),
    );
    const warnings: string[] = [];
    if (loaded !== "absent") {
        if (loaded !== "unreadable") {
            const config = resolveAuth0Config().unwrapOr(null);
            if (config === null) {
                warnings.push("Auth0 configuration is not set; skipping server-side revocation.");
            } else {
                const revoked = await revokeRefreshToken(config, loaded.refreshToken);
                if (revoked.isErr()) warnings.push(describeAuthError(revoked.error));
            }
        }
        const removed = deleteAuth();
        if (removed.isErr()) failures.push(describeAuthError(removed.error));
    }
    const outcome: SignOutOutcome = { keyDeleted, signedIn: loaded !== "absent", warnings };
    return failures.length > 0 ? err({ failures, outcome }) : ok(outcome);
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
    if (!outcome.signedIn) {
        console.log("  No one is logged in.");
        return;
    }
    for (const warning of outcome.warnings) console.warn(`  Warning: ${warning}`);
    console.log("  Logged out.");
}

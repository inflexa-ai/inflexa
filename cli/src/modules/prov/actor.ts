import type { ProvActor } from "../../types/prov.ts";
import { bakedEnv } from "../../lib/env.ts";
import { currentUserSubject } from "../auth/whoami.ts";
import pkg from "../../../package.json";

/**
 * The agent responsible for a user-initiated action: a deterministic pseudonym derived from the
 * signed-in OIDC `sub` claim (`u-<16hex>`, omitting `inflexa:email`), or an anonymous person when
 * unauthenticated or missing `sub`. Omitting `inflexa:email` and hashing `sub` removes literal
 * email strings from `inflexa:agent-user-*` QNames so documents pass `audit-phi` without
 * `--deidentify` and remain stable across email changes. Because the digest is unsalted (so the
 * same user correlates across runs on this machine), it is a deterministic pseudonym rather than
 * an irreversible mask for email-shaped SAML/OIDC `sub` values; use `prov export --deidentify`
 * before sharing documents outside a trusted boundary.
 */
export function currentUserActor(): ProvActor {
    const sub = currentUserSubject();
    if (sub === null) return { kind: "anonymous" };
    const hex16 = new Bun.CryptoHasher("sha256").update(sub).digest("hex").slice(0, 16);
    return { kind: "user", id: `u-${hex16}` };
}

/** The agent for a change inflexa makes autonomously: the CLI itself, stamped with its version and source commit. */
export function systemActor(): ProvActor {
    return { kind: "system", label: "inflexa cli", version: pkg.version, commit: bakedEnv.gitCommit };
}

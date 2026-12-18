import { fail } from "../../lib/cli.ts";
import { loadOrGenerateKeypair } from "./signing.ts";
import { addTrustedKey, describeTrustedKeyError, loadLocalKeyIdentity, loadTrustedKeys, removeTrustedKey } from "./trust.ts";

/**
 * `inflexa prov key show [--json]` — print this machine's Ed25519 provenance signing public key
 * and its canonical RFC 7638 `sha256:<64 hex>` fingerprint. Generates the keypair on first use
 * if none exists yet so an operator can immediately share their fingerprint with collaborators.
 */
export async function runProvKeyShow(options: { json?: boolean } = {}): Promise<void> {
    const localResult = loadLocalKeyIdentity();
    if (localResult.isErr()) fail(describeTrustedKeyError(localResult.error));

    let identity = localResult.value;
    if (identity === null) {
        const generated = await loadOrGenerateKeypair();
        if (generated.isErr()) fail(`Could not load or generate local signing keypair (${generated.error.type}).`);
        // Reload through `loadLocalKeyIdentity()` so first-run and later runs emit the exact same
        // minimal `{ kty, crv, x }` public JWK shape without WebCrypto-only `ext`/`key_ops` keys.
        const reloaded = loadLocalKeyIdentity();
        if (reloaded.isErr()) fail(describeTrustedKeyError(reloaded.error));
        if (reloaded.value === null) fail("Could not reload newly generated local signing keypair.");
        identity = reloaded.value;
    }

    if (options.json === true) {
        console.log(JSON.stringify({ fingerprint: identity.fingerprint, publicKey: identity.publicKey }, null, 2));
        return;
    }
    console.log(`Fingerprint: ${identity.fingerprint}`);
    console.log(`Public JWK:  ${JSON.stringify(identity.publicKey)}`);
}

/**
 * `inflexa prov key ls [--json]` — list this machine's local signing key (`self`, when present)
 * alongside all pinned keys stored in `prov_trusted_keys.json`. Fails closed on a corrupt keyring.
 */
export function runProvKeyLs(options: { json?: boolean } = {}): void {
    const local = loadLocalKeyIdentity().match(
        (v) => v,
        (e) => fail(describeTrustedKeyError(e)),
    );
    const keyring = loadTrustedKeys().match(
        (v) => v,
        (e) => fail(describeTrustedKeyError(e)),
    );

    if (options.json === true) {
        console.log(
            JSON.stringify(
                {
                    self: local === null ? null : { name: "self", fingerprint: local.fingerprint, publicKey: local.publicKey },
                    trusted: keyring.keys,
                },
                null,
                2,
            ),
        );
        return;
    }

    if (local === null && keyring.keys.length === 0) {
        console.log("No local signing key or trusted provenance keys configured.");
        return;
    }
    if (local !== null) {
        console.log(`self  ${local.fingerprint}  (local machine key)`);
    }
    for (const entry of keyring.keys) {
        console.log(`${entry.name}  ${entry.fingerprint}  (added ${entry.addedAt})`);
    }
}

/** `inflexa prov key trust <name> <key-file-or-fingerprint>` — pin a signer key in `prov_trusted_keys.json`. */
export async function runProvKeyTrust(name: string, input: string): Promise<void> {
    const added = (await addTrustedKey(name, input)).match(
        (entry) => entry,
        (e) => fail(describeTrustedKeyError(e)),
    );
    console.log(`Trusted provenance key "${added.name}" (${added.fingerprint}).`);
}

/** `inflexa prov key rm <name-or-fingerprint>` — remove a pinned signer key from `prov_trusted_keys.json`. */
export async function runProvKeyRm(ref: string): Promise<void> {
    const removed = (await removeTrustedKey(ref)).match(
        (entry) => entry,
        (e) => fail(describeTrustedKeyError(e)),
    );
    console.log(`Removed trusted provenance key "${removed.name}" (${removed.fingerprint}).`);
}

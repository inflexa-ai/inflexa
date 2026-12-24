import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";

// This directory must not import the kernel: a defect of the kernel must not come into the vectors that show it.

export const utf8 = (text) => Buffer.from(text, "utf8");
export const unhex = (text) => Buffer.from(text, "hex");
export const hex = (bytes) => Buffer.from(bytes).toString("hex");
export const base64 = (bytes) => Buffer.from(bytes).toString("base64");
export const base64url = (bytes) => Buffer.from(bytes).toString("base64url");
export const sha256 = (...parts) => createHash("sha256").update(Buffer.concat(parts)).digest();

/** RFC 8785 for a value that has only well-formed text. `sort` compares UTF-16 units, as the RFC demands. */
export function canonical(value) {
    // oxlint-disable-next-line @inflexa-ai/no-typeof-object -- this walks each JSON value, and it validates none
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    const fields = Object.keys(value).sort();
    return `{${fields.map((name) => `${JSON.stringify(name)}:${canonical(value[name])}`).join(",")}}`;
}

/** Changes fields of a copy. `undefined` removes a field. */
export function withFields(value, change) {
    const copy = { ...value, ...change };
    for (const name of Object.keys(change)) if (change[name] === undefined) delete copy[name];
    return copy;
}

/** Adds an own field `__proto__`, which an assignment does not do. */
export function withProto(value, content = 1) {
    return Object.defineProperty(value, "__proto__", { value: content, enumerable: true });
}

export const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
export const BASE64URL = BASE64.replace("+/", "-_");

/** Sets the lowest pad bit of a text whose pad bits are zero. */
export function withPadBit(text, alphabet) {
    const digits = text.replace(/=+$/, "");
    if (digits.length % 4 === 0) throw new Error("the text has no pad bit");
    return digits.slice(0, -1) + alphabet[alphabet.indexOf(digits.at(-1)) + 1] + text.slice(digits.length);
}

/** Two vectors of one file must not have the same name. */
export function uniqueNames() {
    const names = new Set();
    return (name) => {
        if (names.has(name)) throw new Error(`two vectors with the name ${name}`);
        names.add(name);
        return name;
    };
}

export const keyId = (x) => `urn:ietf:params:oauth:jwk-thumbprint:sha-256:${base64url(sha256(utf8(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`)))}`;

export function testKey(name, test, seedHex) {
    // The fixed PKCS #8 prefix of an Ed25519 private key (RFC 8410): node:crypto does not import a raw seed.
    const key = createPrivateKey({ key: unhex(`302e020100300506032b657004220420${seedHex}`), format: "der", type: "pkcs8" });
    const { x } = createPublicKey(key).export({ format: "jwk" });
    return {
        name,
        rule: `RFC 8032 section 7.1, ${test}`,
        seedHex,
        publicKeyHex: hex(Buffer.from(x, "base64url")),
        id: keyId(x),
        jwk: { crv: "Ed25519", kty: "OKP", x },
        sign: (message) => sign(null, message, key),
    };
}

export const key1 = testKey("key-1", "TEST 1", "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60");
export const key2 = testKey("key-2", "TEST 2", "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb");
export const key3 = testKey("key-3", "TEST 3", "c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7");

export const PAYLOAD_TYPE = "application/vnd.in-toto+json";

export function pae(payloadType, payload) {
    const type = utf8(payloadType);
    return Buffer.concat([utf8(`DSSEv1 ${type.length} `), type, utf8(` ${payload.length} `), payload]);
}

export const signatureOf = (key, payload, payloadType = PAYLOAD_TYPE) => ({ keyid: key.id, sig: base64(key.sign(pae(payloadType, payload))) });

export const envelopeOf = (payload, key = key1, payloadType = PAYLOAD_TYPE) =>
    canonical({ payload: base64(payload), payloadType, signatures: [signatureOf(key, payload, payloadType)] });

export const ORIGIN = "inflexa.ai/prov/org/5b0c1a52-6d0c-4a53-9d3e-0a4b7f6f2c11";
export const ANALYSIS_1 = "018f3a5e-7c1b-7d2a-9b1e-2f6c0d9a4e55";
export const ANALYSIS_2 = "7d2c51f0-3b7e-4a55-8c0e-1f9a2b3c4d5e";
export const FOLD = "inflexa.ai/prov/fold/v1";
export const DIALECT = "0.12.0";

export const predicateType = (kind) => `https://inflexa.ai/prov/${kind}/v1`;

export function statement(kind, predicate, digest = predicate.sha256 ?? hex(sha256(utf8(canonical(predicate))))) {
    return {
        _type: "https://in-toto.io/Statement/v1",
        predicate,
        predicateType: predicateType(kind),
        subject: [{ digest: { sha256: digest }, name: kind }],
    };
}

import {
    ANALYSIS_1,
    BASE64,
    base64,
    canonical,
    envelopeOf,
    hex,
    key1,
    key2,
    key3,
    ORIGIN,
    pae,
    PAYLOAD_TYPE,
    signatureOf,
    statement,
    uniqueNames,
    unhex,
    utf8,
    withFields,
    withPadBit,
} from "./lib.mjs";

const TEXT = "The text";
const SPEC = "DSSE v1.0.2 protocol.md, ";
const PROFILE = "The envelope, ";
const RULE = {
    protocol: `${SPEC}Protocol`,
    decoding: `${SPEC}Protocol: Reject if decoding fails`,
    definition: `${SPEC}Signature Definition`,
    signers: `${SPEC}Multi-signature Verification`,
    fields: `${PROFILE}fields`,
    base64: `${PROFILE}base64`,
    keyid: `${PROFILE}keyid`,
    limits: `${PROFILE}limits`,
    steps: `${PROFILE}order of the steps`,
    payloadType: `${PROFILE}payloadType`,
    group: "RFC 8032 section 5.1.7",
};

function toUrlSafe(text) {
    const changed = text.replaceAll("+", "-").replaceAll("/", "_");
    if (changed === text) throw new Error("the two alphabets give the same text");
    return changed;
}

/** `S` of the signature plus the order of the group: the same point equation, and another text. */
function withLargeS(signature) {
    const order = 2n ** 252n + 27742317777372353535851937790883648493n;
    const s = BigInt(`0x${hex(Buffer.from(signature.subarray(32)).reverse())}`) + order;
    return Buffer.concat([signature.subarray(0, 32), unhex(s.toString(16).padStart(64, "0")).reverse()]);
}

const entry = { origin: ORIGIN, analysisId: ANALYSIS_1, eventId: "run-1/started", scope: "run:run-1", order: 0, delta: { activity: { a: {} } } };
const payload = utf8(canonical(statement("entry", entry)));
const base = envelopeOf(payload);
const fields = JSON.parse(base);

function paeVectors() {
    const vector = (name, rule, payloadType, bytes) => ({ name, rule, payloadType, payloadHex: hex(bytes), paeHex: hex(pae(payloadType, bytes)) });
    const helloWorld = "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9";
    const example = `{"_type":"https://in-toto.io/Statement/v1","subject":[{"name":"example","digest":{"sha256":"${helloWorld}"}}],"predicateType":"https://example.com/predicate/v1","predicate":{"note":"one"}}`;
    return [
        vector("the example of the specification", `${SPEC}Test Vectors`, "http://example.com/HelloWorld", utf8("hello world")),
        vector("an empty type and an empty payload have the length 0", RULE.definition, "", utf8("")),
        vector("an empty payload under the in-toto type", RULE.definition, PAYLOAD_TYPE, utf8("")),
        vector("a length counts bytes, not characters", RULE.definition, "text/é🧬", utf8("héllo 🧬")),
        vector("a payload is bytes, not text", RULE.definition, "application/octet-stream", unhex("000a0d207f80fffe")),
        vector("a payload that looks like a length and a separator", RULE.definition, "a 1 b", utf8("3 DSSEv1 0  0 ")),
        vector("a Statement", RULE.definition, PAYLOAD_TYPE, utf8(example)),
    ];
}

export function dsse() {
    const accept = [];
    const refuse = [];
    const unique = uniqueNames();
    const ids = (keys) => keys.map((key) => key.id);

    function yes(name, rule, envelope, { bytes = payload, trusted = [key1], signedBy = [key1] } = {}) {
        accept.push({
            name: unique(name),
            rule,
            envelope,
            trustedKeys: ids(trusted),
            payloadHex: hex(bytes),
            paeHex: hex(pae(PAYLOAD_TYPE, bytes)),
            signedBy: ids(signedBy),
        });
    }
    function no(name, rule, reason, envelope, trusted = [key1]) {
        if (envelope === base) throw new Error(`the envelope is correct: ${name}`);
        const input = typeof envelope === "string" ? { envelope } : { envelopeHex: hex(envelope) };
        refuse.push({ name: unique(name), rule, reason, ...input, trustedKeys: ids(trusted) });
    }

    const change = (fieldsToSet) => canonical(withFields(fields, fieldsToSet));
    const signatures = (...list) => change({ signatures: list });
    const [first] = fields.signatures;
    const second = signatureOf(key2, payload);
    const bytes = Buffer.from(first.sig, "base64");
    const flipped = Buffer.from(bytes);
    flipped[0] ^= 1;
    const invalid = base64(flipped);
    const longer = base64(Buffer.concat([bytes, Buffer.of(0)]));

    yes("one signature", RULE.protocol, base);
    // The base64 of this text has a character that the two alphabets write in two ways.
    const mixed = utf8('{"a":"??>>~~é🧬"}');
    yes("base64 with + and /, and characters outside ASCII", RULE.base64, envelopeOf(mixed), { bytes: mixed });
    const noText = unhex("000a0d207f80fffe");
    yes("the envelope step does not read the payload", RULE.steps, envelopeOf(noText), { bytes: noText });
    yes("an empty payload", RULE.steps, envelopeOf(utf8("")), { bytes: utf8("") });
    const both = [key1, key2];
    yes("two signatures of two trusted keys", RULE.signers, signatures(first, second), { trusted: both, signedBy: both });
    yes("an invalid signature before a valid one is skipped", RULE.signers, signatures({ keyid: key1.id, sig: invalid }, second), {
        trusted: both,
        signedBy: [key2],
    });
    yes("an invalid signature after a valid one is skipped", RULE.signers, signatures(first, { keyid: key2.id, sig: invalid }), { trusted: both });
    yes("a signature of a key that is not trusted is skipped", RULE.signers, signatures(second, first));
    yes("the same signature two times is one signer", RULE.keyid, signatures(first, first));
    yes("a signature of 65 bytes before a valid one of the same key", RULE.keyid, signatures({ keyid: key1.id, sig: longer }, first));
    yes("a keyid that is not a key id is skipped", RULE.keyid, signatures({ keyid: "key-1", sig: invalid }, first));
    yes("8 signatures", RULE.limits, signatures(...Array(7).fill(second), first));
    no("9 signatures", RULE.limits, "envelope", signatures(...Array(8).fill(second), first));

    // The text of the envelope.
    const swapped = (from, to) => base.replace(from, () => to);
    const reversed = JSON.stringify({ sig: first.sig, keyid: first.keyid });
    no("text after the envelope", TEXT, "envelope", `${base}{}`);
    no("an envelope with a space and a line feed at the end", TEXT, "envelope", `${base} \n`);
    no("a space before the envelope", TEXT, "envelope", ` ${base}`);
    no("a space in the envelope", TEXT, "envelope", swapped(',"payloadType"', ', "payloadType"'));
    no(
        "the fields in another order",
        TEXT,
        "envelope",
        JSON.stringify({ payloadType: fields.payloadType, payload: fields.payload, signatures: fields.signatures }),
    );
    no("the fields of a signature in another order", TEXT, "envelope", swapped(JSON.stringify(first), reversed));
    no("another escape in the payload type", TEXT, "envelope", swapped("application/vnd", "application\\/vnd"));
    no("a byte order mark before the envelope", TEXT, "envelope", `\ufeff${base}`);
    no("two payload fields, the first one with other content", TEXT, "envelope", swapped("{", '{"payload":"AAAA",'));
    no("two payload fields that are equal", TEXT, "envelope", swapped("{", `{"payload":"${fields.payload}",`));
    no("two keyid fields", TEXT, "envelope", swapped('{"keyid"', `{"keyid":"${key2.id}","keyid"`));
    const notUtf8 = utf8(change({ payloadType: `${PAYLOAD_TYPE}X` }));
    notUtf8[notUtf8.indexOf("jsonX") + 4] = 0xff;
    no("an envelope that is not UTF-8", TEXT, "envelope", notUtf8);
    no("an envelope that is not JSON", TEXT, "envelope", base.slice(0, -1));
    no("an empty envelope", TEXT, "envelope", "");

    // The fields.
    no("an envelope that is an array", RULE.fields, "envelope", `[${base}]`);
    no("an envelope that is null", RULE.fields, "envelope", "null");
    no("another field", RULE.fields, "envelope", change({ extra: { a: [1] } }));
    no("another field two times", TEXT, "envelope", swapped("{", '{"extra":1,"extra":2,'));
    no("another field with a surrogate alone", TEXT, "envelope", swapped("{", '{"note":"\\ud800",'));
    no("another field __proto__", RULE.fields, "envelope", swapped("{", '{"__proto__":1,'));
    no("another field in a signature", RULE.fields, "envelope", signatures({ ...first, cert: "x" }));
    no("a field __proto__ in a signature", RULE.fields, "envelope", swapped('{"keyid"', '{"__proto__":1,"keyid"'));
    no("a payload type with a name in another case beside the correct one", RULE.fields, "envelope", change({ PayloadType: PAYLOAD_TYPE }));
    const wrongForms = [
        ["absent", undefined],
        ["null", null],
        ["a number", 7],
    ];
    for (const field of ["payload", "payloadType", "signatures"]) {
        const forms = [...wrongForms, ["an object", {}], field === "signatures" ? ["a text", "x"] : ["an array", []]];
        for (const [form, content] of forms) no(`${field}: ${form}`, RULE.fields, "envelope", change({ [field]: content }));
    }
    for (const field of ["keyid", "sig"])
        for (const [form, content] of [...wrongForms, ["an array", []]])
            no(`signatures.1.${field}: ${form}, after a valid signature`, RULE.fields, "envelope", signatures(first, withFields(second, { [field]: content })));
    for (const [form, content] of [
        ["null", null],
        ["a text", "x"],
        ["an array", []],
    ])
        no(`signatures.1: ${form}`, RULE.fields, "envelope", signatures(first, content));
    no("one signature with no keyid", RULE.keyid, "envelope", signatures({ sig: first.sig }));
    no("one signature with an empty keyid", RULE.keyid, "envelope", signatures({ keyid: "", sig: first.sig }));
    no("sig in another case only", RULE.fields, "envelope", signatures({ keyid: key1.id, Sig: first.sig }));

    // The base64.
    const whiteSpace = [
        ["a line break", "\n"],
        ["a carriage return", "\r"],
        ["a tab", "\t"],
        ["a form feed", "\f"],
        ["a space", " "],
    ];
    for (const [name, character] of whiteSpace)
        no(`${name} in the payload`, RULE.base64, "base64", change({ payload: `${fields.payload.slice(0, 76)}${character}${fields.payload.slice(76)}` }));
    const padded = JSON.parse(paddedEnvelope());
    no("a payload with no padding", RULE.base64, "base64", canonical({ ...padded, payload: padded.payload.replaceAll("=", "") }));
    no("a pad bit that is not zero in the payload", RULE.base64, "base64", canonical({ ...padded, payload: withPadBit(padded.payload, BASE64) }));
    no("one pad character more", RULE.base64, "base64", canonical({ ...padded, payload: `${padded.payload}=` }));
    no("a pad bit that is not zero in the signature", RULE.base64, "base64", signatures({ ...first, sig: withPadBit(first.sig, BASE64) }));
    const mixedFields = JSON.parse(envelopeOf(mixed));
    no("the URL-safe alphabet in the payload", RULE.base64, "base64", canonical({ ...mixedFields, payload: toUrlSafe(mixedFields.payload) }));
    no("the URL-safe alphabet in the signature", RULE.base64, "base64", signatures({ ...first, sig: toUrlSafe(first.sig) }));
    no("a line break in the signature", RULE.base64, "base64", signatures({ ...first, sig: `${first.sig}\n` }));
    no("a malformed signature before a valid signature", RULE.decoding, "base64", signatures({ keyid: key2.id, sig: "!" }, first), both);
    no("a malformed signature after a valid signature", RULE.decoding, "base64", signatures(first, { keyid: key2.id, sig: "!" }), both);
    no("a malformed signature under an unknown keyid after a valid signature", RULE.decoding, "base64", signatures(first, { keyid: "other", sig: "!" }));

    // The signatures.
    const signed = (message) => signatures({ keyid: key1.id, sig: base64(key1.sign(message)) });
    no("an empty list of signatures", RULE.signers, "signature", signatures());
    no("an empty sig", RULE.signers, "signature", signatures({ ...first, sig: "" }));
    no("one bit of the signature changed", RULE.protocol, "signature", signatures({ ...first, sig: invalid }));
    const otherPayload = Buffer.from(payload);
    otherPayload[otherPayload.indexOf("started")] ^= 1;
    no("one byte of the payload changed", RULE.protocol, "signature", change({ payload: base64(otherPayload) }));
    no("a signature over another payload type", RULE.definition, "signature", signed(pae("application/json", payload)));
    no("a payload type that the signature does not cover", RULE.definition, "signature", change({ payloadType: "application/json" }));
    no("a signature over the payload with no PAE", RULE.definition, "signature", signed(payload));
    no("a signature over the base64 text of the payload", RULE.definition, "signature", signed(pae(PAYLOAD_TYPE, utf8(fields.payload))));
    no("a signature of a key that is not trusted", RULE.signers, "signature", signatures(second));
    no("a signature of a key that is not trusted, under the keyid of a trusted key", RULE.definition, "signature", signatures({ ...second, keyid: key1.id }));
    no("the keyid of another trusted key", RULE.keyid, "signature", signatures({ ...first, keyid: key2.id }), both);
    no("a keyid that names no trusted key", RULE.keyid, "signature", signatures({ ...first, keyid: key3.id }));
    no("the key id in another case", RULE.keyid, "signature", signatures({ ...first, keyid: key1.id.toUpperCase() }));
    no("no trusted key", RULE.signers, "signature", signatures(first, second), []);
    no("a signature whose S is not below the group order", RULE.group, "signature", signatures({ ...first, sig: base64(withLargeS(bytes)) }));
    no("a signature of 63 bytes", RULE.group, "signature", signatures({ ...first, sig: base64(bytes.subarray(0, 63)) }));
    no("a signature of 65 bytes", RULE.group, "signature", signatures({ ...first, sig: longer }));

    // The payload type.
    const payloadTypes = [
        ["a signed payload type that is not supported", "application/json"],
        ["a payload type in another case", "application/vnd.in-toto+JSON"],
        ["the payload type of one predicate", "application/vnd.in-toto.example+json"],
        ["an empty payload type", ""],
    ];
    for (const [name, type] of payloadTypes) no(name, RULE.payloadType, "payload-type", envelopeOf(payload, key1, type));

    const keys = [key1, key2, key3].map(({ name, rule, seedHex, publicKeyHex, id }) => ({ name, rule, seedHex, publicKeyHex, keyId: id }));
    return { keys, pae: paeVectors(), accept, refuse };
}

/** An envelope whose payload has two pad characters in base64. */
function paddedEnvelope() {
    for (let scope = "run:1"; ; scope += "1") {
        const text = utf8(canonical(statement("entry", { ...entry, scope })));
        if (text.length % 3 === 1) return envelopeOf(text);
    }
}

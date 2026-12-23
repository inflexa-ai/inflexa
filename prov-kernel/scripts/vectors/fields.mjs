import { BASE64URL, base64url, key2, unhex, withPadBit, withProto } from "./lib.mjs";

// The table of the field vectors. `FIELDS` gives a type to each field, and `FORMS` gives the wrong forms of each type and
// its extreme correct forms. Thus a new field gets each of its vectors from one line.

const HASH = "ab".repeat(32);
const { x } = key2.jwk;
const xOf = (point) => base64url(unhex(point));

const count = {
    wrong: [
        ["a negative number", -1],
        ["a fraction", 1.5],
        ["2^53", 2 ** 53],
        ["a string", "1"],
        ["an array", [1]],
    ],
    right: [
        ["0", 0],
        ["2^53 - 1", 2 ** 53 - 1],
    ],
};

const PARTS = ["1/1", "0/2", "3/2", "2/1", "1/1000", "01/2", "1/02", "1", "1/2/3", " 1/2", "1/2\n", "+1/2", "1 / 2", "a/b", ""];

export const FORMS = {
    hash: {
        wrong: [
            ["63 digits", "a".repeat(63)],
            ["65 digits", "a".repeat(65)],
            ["uppercase digits", HASH.toUpperCase()],
            ["a letter that is not hex", `g${HASH.slice(1)}`],
            ["a line feed at the end", `${HASH}\n`],
            ["a prefix", `sha256:${HASH}`],
            ["a number", 7],
        ],
    },
    count,
    countOne: { wrong: [["0", 0], ...count.wrong], right: [["2^53 - 1", 2 ** 53 - 1]] },
    text: {
        wrong: [
            ["no character", ""],
            ["257 bytes", "e".repeat(257)],
            ["129 characters of 2 bytes", "é".repeat(129)],
            ["a NUL and a line feed", "a\u0000\nb"],
            ["the control character U+001F", "a\u001fb"],
            ["the control character U+007F", "a\u007f"],
            ["the control character U+0085", "a\u0085"],
            ["a number", 7],
        ],
        right: [
            ["256 bytes", "e".repeat(256)],
            ["128 characters of 2 bytes", "é".repeat(128)],
            ["spaces, U+200B, and U+2028", " a\u200b\u2028b "],
        ],
    },
    reason: {
        wrong: [
            ["no character", ""],
            ["65 characters", "r".repeat(65)],
            ["an uppercase letter", "Too-large"],
            ["a digit", "error-404"],
            ["a space", "too large"],
            ["a hyphen at the start", "-too"],
            ["a hyphen at the end", "too-"],
            ["a line feed at the end", "too\n"],
            ["a number", 7],
        ],
        right: [
            ["64 characters", "r".repeat(64)],
            ["1 character", "r"],
        ],
    },
    origin: {
        wrong: [
            ["no character", ""],
            ["256 characters", "o".repeat(256)],
            ["a space", "inflexa.ai/prov/a b"],
            ["a plus", "inflexa.ai/prov/a+b"],
            ["a line feed at the end", "inflexa.ai/prov/a\n"],
            ["U+007F", "inflexa.ai/prov/a\u007f"],
            ["U+200B", "inflexa.ai/prov/a\u200b"],
            ["a letter outside ASCII", "inflexa.ai/prov/é"],
            ["a number", 7],
        ],
        right: [
            ["255 characters", "o".repeat(255)],
            ["1 character", "a"],
            ["another domain", "logs.customer.example/prov/1"],
            ["each other printable character", "!\"#$%&'()*,-./:;<=>?@[\\]^_`{|}~"],
        ],
    },
    uuid: {
        wrong: [
            ["uppercase digits", "018F3A5E-7C1B-7D2A-9B1E-2F6C0D9A4E55"],
            ["no hyphens", "018f3a5e7c1b7d2a9b1e2f6c0d9a4e55"],
            ["braces", "{018f3a5e-7c1b-7d2a-9b1e-2f6c0d9a4e55}"],
            ["a line feed at the end", "018f3a5e-7c1b-7d2a-9b1e-2f6c0d9a4e55\n"],
            ["a letter that is not hex", "g18f3a5e-7c1b-7d2a-9b1e-2f6c0d9a4e55"],
            ["one digit more", "018f3a5e-7c1b-7d2a-9b1e-2f6c0d9a4e550"],
            ["a number", 7],
        ],
        right: [
            ["only zeros", "00000000-0000-0000-0000-000000000000"],
            ["no known version and no known variant", "12345678-1234-0234-0234-123456789012"],
        ],
    },
    oneOf: {
        wrong: [
            ["another word", "other"],
            ["no character", ""],
            ["a number", 7],
        ],
    },
    string: {
        wrong: [
            ["a number", 7],
            ["an array", []],
        ],
    },
    part: {
        wrong: [...PARTS.map((part) => [JSON.stringify(part), part]), ["a number", 1]],
        right: [
            ["1/2", "1/2"],
            ["999/999", "999/999"],
        ],
    },
    time: {
        wrong: [
            ["the second 60", "2016-12-31T23:59:60Z"],
            ["the minute 60", "2026-12-22T10:60:00Z"],
            ["the hour 24", "2026-12-22T24:00:00Z"],
            ["the month 13", "2026-13-01T10:00:00Z"],
            ["the month 00", "2026-00-01T10:00:00Z"],
            ["the day 00", "2026-12-00T10:00:00Z"],
            ["a day that does not exist", "2026-02-30T10:00:00Z"],
            ["a leap day of another year", "2026-02-29T10:00:00Z"],
            ["no seconds", "2026-12-22T10:00Z"],
            ["an offset", "2026-12-22T10:00:00+00:00"],
            ["no time zone", "2026-12-22T10:00:00"],
            ["a lowercase t", "2026-12-22t10:00:00Z"],
            ["a lowercase z", "2026-12-22T10:00:00z"],
            ["a space for the T", "2026-12-22 10:00:00Z"],
            ["a comma before the part of a second", "2026-12-22T10:00:00,5Z"],
            ["an empty part of a second", "2026-12-22T10:00:00.Z"],
            ["one digit for the hour", "2026-12-22T1:00:00Z"],
            ["a line feed at the end", "2026-12-22T10:00:00Z\n"],
            ["a number", 7],
        ],
        right: [
            ["9 digits for the part of a second", "2026-12-22T10:00:00.123456789Z"],
            ["12 digits for the part of a second", "2026-12-22T10:00:00.123456789012Z"],
            ["a leap day", "2028-02-29T00:00:00Z"],
            ["the last second of a day", "2026-12-22T23:59:59Z"],
        ],
    },
    object: {
        wrong: [
            ["an array", []],
            ["a text", "{}"],
            ["a number", 7],
        ],
    },
    list: {
        wrong: [
            ["no item", []],
            ["an object", {}],
            ["a text", "e1"],
        ],
    },
    keyX: {
        wrong: [
            ["no character", ""],
            ["padding", `${x}=`],
            ["a pad bit that is not zero", withPadBit(x, BASE64URL)],
            ["31 bytes", x.slice(0, 42)],
            ["a point of small order", "A".repeat(43)],
            ["a point that is not on the curve", xOf(`02${"00".repeat(31)}`)],
            ["y = 3 written as p + 3", xOf(`f0${"ff".repeat(30)}7f`)],
            ["a number", 7],
        ],
    },
};

const event = { origin: "origin", analysisId: "uuid", eventId: "text" };
const through = { throughSeq: "count", throughLeafHash: "hash" };
const publicKey = { publicKey: "object", "publicKey.kty": "oneOf", "publicKey.crv": "oneOf", "publicKey.x": "keyX" };

/** The type of each field. `?` marks a field that can be absent. A path with a point is a field of a nested object, or an item of a list. */
export const FIELDS = {
    entry: { ...event, scope: "text", order: "count", "part?": "part", "writer?": "text", delta: "object" },
    snapshot: { ...event, ...through, sha256: "hash", fold: "text", dialect: "text", transform: "oneOf" },
    gapEvents: { ...event, reason: "reason", "eventIds?": "list", "eventIds.1": "text", "scope?": "text", "orders?": "list", "orders.1": "count" },
    gapCount: { ...event, reason: "reason", "count?": "countOne" },
    bind: { action: "oneOf", ...publicKey, role: "oneOf", "owner?": "hash" },
    revoke: { action: "oneOf", ...publicKey, reason: "reason", "untrusted?": "object", "untrusted.origin": "origin", "untrusted.fromLeaf": "count" },
    redact: { origin: "origin", subjectKey: "hash", ...through, reason: "reason" },
    recovery: { origin: "origin", restoredTo: "time", sizeBefore: "count", sizeAfter: "count", incident: "text" },
    incident: { origin: "origin", incident: "text" },
    rotation: { origin: "origin", ...publicKey },
    close: { origin: "origin", "lost?": "object", "lost.first": "count", "lost.last": "count" },
    successor: { origin: "origin", retired: "object", "retired.origin": "origin", "retired.size": "count", "retired.root": "hash" },
    replay: { origin: "origin", time: "time", first: "count", last: "count" },
    unknownType: { origin: "origin" },
};

/** A copy of `value` in which `edit` changed the object that holds the last step of `path`. */
function changed(value, path, edit) {
    const copy = structuredClone(value);
    const steps = path.split(".");
    const last = steps.pop();
    edit(
        steps.reduce((object, step) => object[step], copy),
        last,
    );
    return copy;
}

const set = (value, path, content) =>
    changed(value, path, (object, name) => {
        object[name] = content;
    });

/** Each change of `value` that the table gives. `isNestedProto` marks a field `__proto__` of a nested object. */
export function* changes(value, fields) {
    for (const [spec, type] of Object.entries(fields)) {
        const path = spec.replace("?", "");
        const isItem = /\.\d$/.test(path);
        if (!spec.endsWith("?") && !isItem) yield { path, form: "absent", value: changed(value, path, (object, name) => delete object[name]) };
        for (const [form, content] of [["null", null], ...FORMS[type].wrong]) yield { path, form, value: set(value, path, content) };
        for (const [form, content] of FORMS[type].right ?? []) yield { path, form, value: set(value, path, content), isRight: true };
        // `delta` is the one object with no fields of its own.
        if (type !== "object" || path === "delta") continue;
        yield { path: `${path}.other`, form: "a field that the object does not have", value: set(value, `${path}.other`, 1) };
        yield { path, form: "a field __proto__", value: changed(value, path, (object, name) => withProto(object[name])), isNestedProto: true };
    }
    yield { path: "other", form: "a field that the kind does not have", value: { ...value, other: 1 } };
    yield { path: "__proto__", form: "a field that the kind does not have", value: withProto({ ...value }) };
}

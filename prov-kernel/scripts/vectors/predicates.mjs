import { changes, FIELDS, FORMS } from "./fields.mjs";
import {
    ANALYSIS_1,
    ANALYSIS_2,
    canonical,
    DIALECT,
    envelopeOf,
    FOLD,
    hex,
    key1,
    key2,
    ORIGIN,
    predicateType,
    statement,
    uniqueNames,
    utf8,
    withFields,
} from "./lib.mjs";

const HASH_1 = "ab".repeat(32);
const HASH_2 = "cd".repeat(32);
const publicKey = key2.jwk;
const event = { origin: ORIGIN, analysisId: ANALYSIS_1 };

/** One correct predicate of each kind, action, and type. */
const GOOD = {
    entry: { ...event, eventId: "run-1/started", scope: "run:run-1", order: 0, delta: { activity: { a: {} } } },
    snapshot: {
        ...event,
        eventId: "run-1/snapshot",
        sha256: HASH_1,
        throughSeq: 1,
        throughLeafHash: HASH_2,
        fold: FOLD,
        dialect: DIALECT,
        transform: "none",
    },
    gap: { ...event, eventId: "run-1/started", reason: "replay-differs", eventIds: ["run-1/started"] },
    bind: { action: "bind", publicKey, role: "cortex" },
    revoke: { action: "revoke", publicKey, reason: "compromise" },
    redact: { origin: ORIGIN, subjectKey: HASH_1, throughSeq: 3, throughLeafHash: HASH_2, reason: "erasure-request" },
    recovery: { origin: ORIGIN, type: "recovery", restoredTo: "2026-12-22T10:00:00Z", sizeBefore: 10, sizeAfter: 12, incident: "INC-1" },
    incident: { origin: ORIGIN, type: "incident", incident: "INC-1" },
    rotation: { origin: ORIGIN, type: "rotation", publicKey },
    close: { origin: ORIGIN, type: "close" },
    successor: { origin: ORIGIN, type: "successor", retired: { origin: "inflexa.ai/prov/org/old", size: 5, root: HASH_1 } },
    replay: { origin: ORIGIN, type: "replay", time: "2026-12-22T10:00:00Z", first: 3, last: 9 },
};

const OPERATOR_TYPES = ["recovery", "incident", "rotation", "close", "successor", "replay"];

function kindOf(name) {
    if (name === "bind" || name === "revoke") return "key";
    return OPERATOR_TYPES.includes(name) ? "operator" : name;
}

function subjectIdOf(kind, predicate) {
    if (kind === "redact") return null;
    if (kind === "key") return `key:${key2.id}`;
    return kind === "operator" ? `log:${predicate.origin}` : `analysis:${predicate.analysisId}`;
}

const RULE = {
    text: "The text",
    depth: "The text, maximum depth",
    statement: "The Statement",
    kind: "The Statement, kind",
    unknownType: "The predicates, operator with an unknown type",
    otherField: "The predicates, no other field",
    retry: "One record for each event",
};
const rfc8785 = (section) => `The text; RFC 8785 section ${section}`;
const ruleOf = (name) => `The predicates, ${kindOf(name)}`;

export function predicates() {
    const accept = [];
    const refuse = [];
    const retries = [];
    const unique = uniqueNames();
    const goodEntry = statement("entry", GOOD.entry);
    const goodText = canonical(goodEntry);
    const entryFields = { kind: "entry", typeKnown: true, subjectId: `analysis:${ANALYSIS_1}` };

    function yes(name, what, change = {}, { rule = ruleOf(what), typeKnown = true, digest } = {}) {
        const kind = kindOf(what);
        const predicate = withFields(GOOD[what], change);
        const payload = canonical(statement(kind, predicate, digest));
        accept.push({ name: unique(name), rule, payload, kind, typeKnown, subjectId: subjectIdOf(kind, predicate) });
    }
    function no(name, what, change, field, rule = ruleOf(what)) {
        const payload = canonical(statement(kindOf(what), withFields(GOOD[what], change)));
        refuse.push({ name: unique(name), rule, payload, reason: "predicate", field });
    }
    /** An entry whose payload text is wrong. `edit` gets the correct text. */
    function wrongText(name, rule, edit, reason = "statement") {
        const text = edit(goodText);
        if (text === goodText) throw new Error(`the text is correct: ${name}`);
        const isText = typeof text === "string";
        refuse.push({ name: unique(name), rule, payload: isText ? text : undefined, payloadHex: isText ? undefined : hex(text), reason });
    }
    const swap = (from, to) => (text) => {
        if (text.split(from).length !== 2) throw new Error(`not one time in the text: ${from}`);
        return text.replace(from, () => to);
    };
    const withDelta = (text) => swap('{"activity":{"a":{}}}', text);
    const rightDelta = (name, rule, text) => accept.push({ name: unique(name), rule, payload: withDelta(text)(goodText), ...entryFields });

    // Each kind.
    yes("an entry", "entry");
    yes("an entry with each optional field", "entry", { part: "1/2", writer: "cortex-0" });
    yes("an entry with an empty delta", "entry", { delta: {} });
    yes("a snapshot", "snapshot");
    yes("a snapshot with no personal data", "snapshot", { transform: "deidentify" });
    yes("a gap about one event", "gap");
    yes("a gap about one event with its order", "gap", { scope: "run:run-1", orders: [4] });
    const twoEvents = { eventId: "gap-1", eventIds: ["e1", "e2"] };
    yes("a gap about two events", "gap", { ...twoEvents, scope: "run:run-1", orders: [3, 4] });
    yes("a gap with a count", "gap", { eventIds: undefined, count: 3 });
    yes("a gap with a count and as many orders", "gap", { eventIds: undefined, count: 2, scope: "run:run-1", orders: [4, 3] });
    yes("a gap with fewer orders than events", "gap", { ...twoEvents, scope: "run:run-1", orders: [3] });
    yes("a gap with a scope and no orders", "gap", { scope: "run:run-1" });
    yes("a bind", "bind");
    yes("a bind with an owner", "bind", { role: "cli", owner: HASH_1 });
    yes("a revoke", "revoke");
    yes("a revoke from one leaf", "revoke", { untrusted: { origin: ORIGIN, fromLeaf: 5 } });
    yes("a revoke that names a log of another organization", "revoke", {
        untrusted: { origin: "inflexa.ai/prov/org/00000000-0000-0000-0000-00000000000a", fromLeaf: 5 },
    });
    yes("a redact", "redact");
    yes("a recovery", "recovery");
    yes("an incident", "incident");
    yes("a rotation", "rotation");
    yes("a close", "close");
    yes("a close with lost leaves", "close", { lost: { first: 3, last: 3 } });
    yes("a successor", "successor");

    // Each field of each kind, from the table.
    function fieldVectors(name, label, base, full, typeKnown = true) {
        const kind = kindOf(base);
        for (const { path, form, value, isRight, isNestedProto } of changes(full, FIELDS[name])) {
            // A reader does no check of the other fields of an unknown type.
            if (!typeKnown && (path === "other" || path === "__proto__")) continue;
            const vector = { name: unique(`${label}, ${path}: ${form}`), rule: ruleOf(base) };
            if (isRight) {
                accept.push({ ...vector, payload: canonical(statement(kind, value)), kind, typeKnown, subjectId: subjectIdOf(kind, value) });
                continue;
            }
            // The digest of the subject must not be a second wrong thing.
            const digest = typeof value.sha256 === "string" && /^[0-9a-f]{64}$/.test(value.sha256) ? value.sha256 : HASH_1;
            const payload = canonical(statement(kind, value, digest));
            // Some readers name a nested field `__proto__` by its parent, thus it has no one path.
            refuse.push({ ...vector, payload, reason: "predicate", field: isNestedProto ? undefined : path });
        }
    }
    fieldVectors("entry", "entry", "entry", { ...GOOD.entry, part: "1/2", writer: "cortex-0" });
    fieldVectors("snapshot", "snapshot", "snapshot", GOOD.snapshot);
    fieldVectors("gapEvents", "gap with events", "gap", { ...GOOD.gap, ...twoEvents, scope: "run:run-1", orders: [3, 4] });
    fieldVectors("gapCount", "gap with a count", "gap", withFields(GOOD.gap, { eventIds: undefined, count: 3 }));
    fieldVectors("bind", "key bind", "bind", { ...GOOD.bind, owner: HASH_1 });
    fieldVectors("revoke", "key revoke", "revoke", { ...GOOD.revoke, untrusted: { origin: ORIGIN, fromLeaf: 5 } });
    fieldVectors("redact", "redact", "redact", GOOD.redact);
    fieldVectors("recovery", "operator recovery", "recovery", GOOD.recovery);
    fieldVectors("incident", "operator incident", "incident", GOOD.incident);
    fieldVectors("rotation", "operator rotation", "rotation", GOOD.rotation);
    fieldVectors("close", "operator close", "close", { ...GOOD.close, lost: { first: 0, last: 2 ** 53 - 1 } });
    fieldVectors("successor", "operator successor", "successor", GOOD.successor);
    fieldVectors("unknownType", "operator of an unknown type", "incident", { origin: ORIGIN, type: "import" }, false);

    // `type` selects the fields of an operator, thus each word that no type has is an unknown type.
    for (const [form, type] of [["absent", undefined], ["null", null], ...FORMS.reason.wrong])
        no(`operator, type: ${form}`, "incident", { type }, "type", RULE.unknownType);
    const unknown = { typeKnown: false, rule: RULE.unknownType };
    yes("operator, type: 64 characters", "incident", { type: "t".repeat(64) }, unknown);
    yes("an operator record with a type that the reader does not know", "incident", { type: "import", incident: undefined }, unknown);
    yes("an unknown type with other fields", "incident", { type: "import", documents: 3, incident: 7, nested: { a: [null] } }, unknown);

    // A field of another kind, action, or version.
    const otherFields = [
        ["snapshot", "base", "prev"],
        ["snapshot", "base", null],
        ["snapshot", "delta", {}],
        ["snapshot", "writer", "w"],
        ["gap", "part", "1/2"],
        ["gap", "delta", {}],
        ["gap", "writer", "w"],
        ["bind", "reason", "compromise"],
        ["bind", "keyid", key2.id],
        ["revoke", "role", "cli"],
        ["incident", "sizeBefore", 1],
        ["redact", "leafIndexes", [1, 2]],
        ["entry", "Order", 0],
    ];
    for (const [what, field, content] of otherFields)
        no(`${what} with the field ${field}${content === null ? ", which is null" : ""}`, what, { [field]: content }, field, RULE.otherField);

    // The rules between two fields.
    no("a gap with count and eventIds", "gap", { count: 1 }, "count");
    no("a gap with no count and no eventIds", "gap", { eventIds: undefined }, "count");
    no("a gap with one event two times", "gap", { eventId: "gap-1", eventIds: ["e1", "e1"] }, "eventIds");
    no("a gap about one event with another eventId", "gap", { eventId: "gap-1" }, "eventIds");
    no("a gap about two events with the eventId of one of them", "gap", { eventIds: ["run-1/started", "e2"] }, "eventIds");
    no("orders with no scope", "gap", { orders: [3] }, "scope");
    no("one order two times", "gap", { ...twoEvents, scope: "s", orders: [3, 3] }, "orders");
    no("the count 1 with two orders", "gap", { eventIds: undefined, count: 1, scope: "run:run-1", orders: [3, 4] }, "orders");
    no("one event with two orders", "gap", { scope: "s", orders: [3, 4] }, "orders");
    no("lost leaves with the last one before the first one", "close", { lost: { first: 4, last: 3 } }, "lost");

    // More than one wrong field.
    no("a snapshot with base and with no throughSeq", "snapshot", { base: "x", throughSeq: undefined });
    no("an entry with no scope and no order", "entry", { scope: undefined, order: undefined });
    no("an entry with the order -1 and a scope that is a number", "entry", { scope: 5, order: -1 });
    no("an entry with a negative order and a null writer", "entry", { order: -5, writer: null });
    no("a snapshot with only the fields of an event", "snapshot", {
        sha256: undefined,
        throughSeq: undefined,
        throughLeafHash: undefined,
        fold: undefined,
        dialect: undefined,
        transform: undefined,
    });
    no("a gap with only the fields of an event", "gap", { reason: undefined, eventIds: undefined });
    yes("a delta that is not PROV-JSON", "entry", { delta: { entity: 42 } });
    yes("a subject digest that is not the digest of the document", "snapshot", {}, { digest: "00".repeat(32), rule: RULE.statement });

    // The text.
    rightDelta(
        "numbers in their one form",
        rfc8785("3.2.2.3"),
        '{"a":[0,1,-1,0.1,1e-7,0.000001,100000000000000000000,1e+21,9007199254740992,9007199254740994,1.7976931348623157e+308,5e-324]}',
    );
    rightDelta("strings in their one form", rfc8785("3.2.2.2"), '{"a":"\\b\\t\\n\\f\\r\\"\\\\/\\u000b\\u001f\u007f\u2028<>&\'é🧬\uffff\\\\ud800"}');
    rightDelta(
        "names in the order of their UTF-16 units",
        rfc8785("3.2.3"),
        '{"":1,"1":1,"10":2,"2":3,"A":1,"__proto__":{"a":1},"a":2,"e\u0301":1,"é":2,"😀":1,"\ufb33":2}',
    );
    const arrays = (levels) => "[".repeat(levels) + "]".repeat(levels);
    const objects = (levels) => `${'{"a":'.repeat(levels - 1)}{}${"}".repeat(levels - 1)}`;
    rightDelta("arrays to the level 64", RULE.depth, `{"a":${arrays(61)}}`);
    rightDelta("objects to the level 64", RULE.depth, objects(62));
    wrongText("arrays to the level 65", RULE.depth, withDelta(`{"a":${arrays(62)}}`));
    wrongText("objects to the level 65", RULE.depth, withDelta(objects(63)));
    wrongText("arrays to the level 9003", RULE.depth, withDelta(`{"a":${arrays(9000)}}`));
    wrongText("two fields of one name in the predicate", RULE.text, swap('"scope":"run:run-1"', '"scope":"a","scope":"b"'));
    wrongText("two values of order", RULE.text, swap('"order":0', '"order":7,"order":0'));
    wrongText("two fields of one name in delta", RULE.text, withDelta('{"a":1,"a":2}'));
    wrongText("two equal fields", RULE.text, withDelta('{"a":1,"a":1}'));
    wrongText("two fields of one name, one with an escape", RULE.text, withDelta('{"a":1,"\\u0061":1}'));
    wrongText("two fields __proto__", RULE.text, withDelta('{"__proto__":1,"__proto__":1}'));
    wrongText("two predicates", RULE.text, swap('"predicateType"', '"predicate":{},"predicateType"'));
    const orders = [
        ["1e0", "1e0"],
        ["1.0", "1.0"],
        ["-0", "-0"],
        ["2^53 + 1", "9007199254740993"],
        ["4503599627370495.75", "4503599627370495.75"],
        ["01", "01"],
    ];
    for (const [name, number] of orders) wrongText(`the order ${name}`, rfc8785("3.2.2.3"), swap('"order":0', `"order":${number}`));
    const numbers = [
        ["1e400", "1e400"],
        ["2^53 + 1", "9007199254740993"],
        ["-0.0", "-0.0"],
        ["1E+21", "1E+21"],
        ["1e21", "1e21"],
        ["0.1000000000000000055", "0.1000000000000000055"],
        ["1e-400", "1e-400"],
        ["NaN", "NaN"],
    ];
    for (const [name, number] of numbers) wrongText(`the number ${name} in delta`, rfc8785("3.2.2.3"), withDelta(`{"a":${number}}`));
    const strings = [
        ["a high surrogate alone", "\\ud800"],
        ["a low surrogate alone", "\\udc00"],
        ["a surrogate alone in uppercase", "\\uD800"],
        ["a surrogate alone after an escaped backslash", "\\\\\\ud800"],
        ["an escaped pair of surrogates", "\\ud83d\\ude00"],
        ["an escaped slash", "\\/"],
        ["an escaped U+2028", "\\u2028"],
        ["the escape \\u000B", "\\u000B"],
        ["the escape \\u000a", "\\u000a"],
        ["an escaped letter", "\\u0061"],
        ["a control character with no escape", "\u0001"],
    ];
    for (const [name, text] of strings) wrongText(`${name} in delta`, rfc8785("3.2.2.2"), withDelta(`{"a":"${text}"}`));
    wrongText("a surrogate alone in a name", rfc8785("3.2.2.2"), withDelta('{"\\ud800":1}'));
    wrongText("a surrogate alone in the scope", rfc8785("3.2.2.2"), swap("run:run-1", "\\ud800"));
    wrongText("a surrogate alone in the subject", rfc8785("3.2.2.2"), swap('"name":"entry"', '"name":"\\ud800"'));
    wrongText("the fields of delta in another order", rfc8785("3.2.3"), withDelta('{"b":1,"a":2}'));
    wrongText("names in the order of their UTF-8 bytes", rfc8785("3.2.3"), withDelta('{"\ufb33":2,"😀":1}'));
    wrongText("integer names in the order of their numbers", rfc8785("3.2.3"), withDelta('{"1":1,"2":3,"10":2}'));
    wrongText("a space in the payload", RULE.text, swap('"order":0', '"order": 0'));
    wrongText("a space before the payload", RULE.text, (text) => ` ${text}`);
    wrongText("a line feed after the payload", RULE.text, (text) => `${text}\n`);
    wrongText("a byte order mark before the payload", RULE.text, (text) => `\ufeff${text}`);
    wrongText("text after the payload", RULE.text, (text) => `${text}{}`);
    wrongText("a comment after the payload", RULE.text, (text) => `${text}//`);
    wrongText("a payload that is not JSON", RULE.text, (text) => text.slice(0, -1));
    wrongText("an empty payload", RULE.text, () => "");
    wrongText("a payload that is not UTF-8", RULE.text, (text) => {
        const bytes = utf8(text);
        bytes[bytes.indexOf("run:run-1")] = 0xff;
        return bytes;
    });

    // The Statement.
    const withStatement = (change) => () => canonical(withFields(goodEntry, change));
    const [subject] = goodEntry.subject;
    const notAnObject = [
        ["an array", "[]"],
        ["null", "null"],
        ["a number", "1"],
    ];
    for (const [name, text] of notAnObject) wrongText(`a payload that is ${name}`, RULE.statement, () => text);
    const statementFields = {
        _type: "oneOf",
        predicateType: "string",
        predicate: "object",
        subject: "list",
        "subject.0.name": "text",
        "subject.0.digest": "object",
        "subject.0.digest.sha256": "hash",
    };
    for (const { path, form, value, isRight, isNestedProto } of changes(goodEntry, statementFields)) {
        // The kind decides the fields of the predicate, thus these two are not wrong Statements.
        if (path === "predicate.other" || (path === "predicate" && isNestedProto)) continue;
        const name = `Statement, ${path}: ${form}`;
        if (isRight) accept.push({ name: unique(name), rule: RULE.statement, payload: canonical(value), ...entryFields });
        else wrongText(name, RULE.statement, () => canonical(value));
    }
    wrongText("another version of the Statement", RULE.statement, withStatement({ _type: "https://in-toto.io/Statement/v0.1" }));
    wrongText("a Statement with a name in another case", RULE.statement, withStatement({ Predicate: {} }));
    wrongText("two subjects", RULE.statement, withStatement({ subject: [subject, subject] }));
    wrongText("a subject with another field", RULE.statement, withStatement({ subject: [{ ...subject, uri: "x" }] }));
    accept.push({
        name: unique("another name of the subject"),
        rule: RULE.statement,
        payload: withStatement({ subject: [{ ...subject, name: "a file" }] })(),
        ...entryFields,
    });
    const predicateTypes = [
        "https://inflexa.ai/prov/entry/v2",
        "https://inflexa.ai/prov/entry/v1/",
        "https://inflexa.ai/prov/Entry/v1",
        "http://inflexa.ai/prov/entry/v1",
        "https://inflexa.ai/prov//v1",
        "https://inflexa.ai/prov/v1",
        "https://inflexa.ai/prov/entry",
        "https://inflexa.ai/prov/constructor/v1",
        "https://slsa.dev/provenance/v1",
        "",
        predicateType("legacy"),
        predicateType("install-head"),
        predicateType("witness-note"),
    ];
    for (const type of predicateTypes) wrongText(`the predicate type ${JSON.stringify(type)}`, RULE.kind, withStatement({ predicateType: type }), "kind");

    // One record for each event.
    function pair(name, first, second, result) {
        const payloadOf = ([what, change = {}]) => canonical(statement(what, withFields(GOOD[what], change)));
        retries.push({ name: unique(name), rule: RULE.retry, first: payloadOf(first), second: payloadOf(second), result });
    }
    const pairs = [
        ["the same entry", "entry", {}, {}, "same"],
        ["another writer", "entry", { writer: "cortex-0" }, { writer: "cortex-1" }, "same"],
        ["a writer and no writer", "entry", {}, { writer: "cortex-1" }, "same"],
        ["another delta", "entry", {}, { delta: { activity: { b: {} } } }, "conflict"],
        ["another scope", "entry", {}, { scope: "run:run-2" }, "conflict"],
        ["another order", "entry", {}, { order: 1 }, "conflict"],
        ["another part", "entry", { part: "1/2" }, { part: "2/2" }, "new"],
        ["another part with another order and scope", "entry", { part: "1/2" }, { part: "2/2", order: 11, scope: "chat:a" }, "new"],
        ["another count of parts", "entry", { part: "1/2" }, { part: "2/3" }, "conflict"],
        ["no part and then a part", "entry", {}, { part: "1/2" }, "conflict"],
        ["another eventId", "entry", {}, { eventId: "run-1/finished" }, "new"],
        ["the same snapshot", "snapshot", {}, {}, "same"],
        ["another document of a snapshot", "snapshot", {}, { sha256: HASH_2 }, "conflict"],
        ["another leaf of a snapshot", "snapshot", {}, { throughLeafHash: HASH_1 }, "conflict"],
        ["the same gap", "gap", {}, {}, "same"],
        ["another reason of a gap", "gap", {}, { reason: "too-large" }, "conflict"],
    ];
    for (const [name, what, first, second, result] of pairs) pair(name, [what, first], [what, second], result);
    pair("one eventId in two kinds", ["entry"], ["gap"], "new");

    // The vectors after the first release. Each one goes to the end of its list, thus a published vector keeps its place.
    yes("a replay", "replay");
    yes("a replay of one leaf", "replay", { first: 3, last: 3 });
    fieldVectors("replay", "operator replay", "replay", { ...GOOD.replay, first: 0, last: 2 ** 53 - 1 });
    no("a replay with the last leaf before the first one", "replay", { first: 4, last: 3 }, "last");
    no("a gap with no lost event, no scope, and no orders", "gap", { eventIds: [] }, "eventIds");
    no("a gap with a null scope and no orders", "gap", { scope: null }, "scope");
    no("a gap with eventIds and a null count", "gap", { count: null }, "count");
    no("a gap with a count and a null eventIds", "gap", { eventIds: null, count: 3 }, "eventIds");
    yes("a gap with the count 1 and an eventId of 64 characters of 4 bytes", "gap", { eventId: "🧬".repeat(64), eventIds: undefined, count: 1 });
    no("a bind with an owner that is an empty string", "bind", { owner: "" }, "owner");
    const headClaim = { origin: ORIGIN, treeSize: 8, rootHash: HASH_1, subjectKey: HASH_2, subjectSeq: 3, leafIndex: 6, leafHash: HASH_1 };
    wrongText("a head claim is not an entry", "The head claim", () => canonical(statement("head", headClaim)), "kind");
    pair("the same eventId in another analysis", ["entry"], ["entry", { analysisId: ANALYSIS_2 }], "new");

    const headClaims = [
        ["a head claim", {}],
        ["a head claim of a tree with one leaf", { treeSize: 1, subjectSeq: 0, leafIndex: 0 }],
        ["a head claim with an origin that some JSON writers escape", { origin: 'log.example/a"b\\c<d>&e' }],
        ["a head claim with the largest counts", { treeSize: 2 ** 53 - 1, subjectSeq: 2 ** 53 - 2, leafIndex: 2 ** 53 - 2 }],
    ].map(([name, change]) => {
        const payload = canonical(statement("head", { ...headClaim, leafHash: "ef".repeat(32), ...change }));
        return { name: unique(name), rule: "The head claim", payload, keyid: key1.id, envelope: envelopeOf(utf8(payload)) };
    });
    return { accept, refuse, retries, headClaims };
}

import { FORMS } from "./fields.mjs";
import {
    ANALYSIS_1,
    ANALYSIS_2,
    base64,
    canonical,
    DIALECT,
    FOLD,
    hex,
    key1,
    key2,
    key3,
    ORIGIN,
    PAYLOAD_TYPE,
    sha256,
    signatureOf,
    statement,
    testKey,
    unhex,
    uniqueNames,
    utf8,
    withFields,
    withProto,
} from "./lib.mjs";

const OTHER_ORIGIN = "inflexa.ai/prov/org/other";
const ZEROS = "0".repeat(64);
const HASH = "ab".repeat(32);
const ANALYSIS = `analysis:${ANALYSIS_1}`;
const LOG = `log:${ORIGIN}`;
const KEY = `key:${key2.id}`;
const KEY_3 = `key:${key3.id}`;

const trustOf = (...rows) => ({
    format: "inflexa.ai/prov/trust/v1",
    logKeys: rows.map(([key, status]) => ({ publicKey: key.jwk, status, since: "2026-12-22", custody: "kms" })),
});
const TRUST = trustOf([key1, "active"]);
const ONE_COMPROMISED = trustOf([key3, "compromised"], [key1, "active"]);

// The steps of a log. A step gets the newest leaf of each subject and its own index.
const record = (kind, subjectId, predicate, keys, more = {}) => ({ kind, subjectId, predicate, keys, ...more });
const event = { origin: ORIGIN, analysisId: ANALYSIS_1 };
const entry = (order, change = {}, more = {}) =>
    record(
        "entry",
        ANALYSIS,
        withFields({ ...event, eventId: `event-${order}`, scope: "run:1", order, delta: { activity: { [`a${order}`]: {} } } }, change),
        [key2],
        more,
    );
const snapshot =
    (change = {}, more = {}) =>
    ({ head }) =>
        record(
            "snapshot",
            ANALYSIS,
            {
                ...event,
                eventId: "snapshot-1",
                sha256: HASH,
                throughSeq: head?.subjectSeq ?? 0,
                throughLeafHash: head?.leafHash ?? HASH,
                fold: FOLD,
                dialect: DIALECT,
                transform: "none",
                ...change,
            },
            [key2],
            more,
        );
const gap = (change, more = {}) => record("gap", ANALYSIS, { ...event, eventId: "event-2", reason: "lost", eventIds: ["event-2"], ...change }, [key2], more);
const redact =
    (change = {}, more = {}) =>
    ({ head, subjectKey }) =>
        record(
            "redact",
            ANALYSIS,
            { origin: ORIGIN, subjectKey, throughSeq: head?.subjectSeq ?? 0, throughLeafHash: head?.leafHash ?? ZEROS, reason: "erasure-request", ...change },
            [key1],
            more,
        );
const bind = (change = {}, more = {}) => record("key", KEY, { action: "bind", publicKey: key2.jwk, role: "cortex", ...change }, [key1], more);
const revoke = (reason, untrusted, more = {}) =>
    record("key", KEY, withFields({ action: "revoke", publicKey: key2.jwk, reason, untrusted }, untrusted === undefined ? { untrusted } : {}), [key1], more);
const bind3 = record("key", KEY_3, { action: "bind", publicKey: key3.jwk, role: "cli" }, [key1]);
/** A record of `key-2` as one of another key. */
const ofKey = (key, made) => ({ ...made, subjectId: `key:${key.id}`, predicate: { ...made.predicate, publicKey: key.jwk } });
const operator = (type, fields = {}, more = {}) => record("operator", LOG, { origin: ORIGIN, type, ...fields }, [key1], more);
const elsewhere = record("entry", `analysis:${ANALYSIS_2}`, { ...event, analysisId: ANALYSIS_2, eventId: "x", scope: "run:x", order: 0, delta: {} }, [key2]);

const flip = (text) => (text.startsWith("A") ? "B" : "A") + text.slice(1);
const wrongSignature = (key, payload) => ({ ...signatureOf(key, payload), sig: flip(signatureOf(key, payload).sig) });
const signed = (payload, signatures) => canonical({ payload: base64(payload), payloadType: PAYLOAD_TYPE, signatures });

function envelopeOf({ kind, predicate, keys, predicateType, signatures, envelope }) {
    if (envelope !== undefined) return envelope;
    const payload = utf8(canonical(withFields(statement(kind, predicate), predicateType === undefined ? {} : { predicateType })));
    return signed(payload, signatures === undefined ? keys.map((key) => signatureOf(key, payload)) : signatures(payload));
}

// RFC 6962, section 2.1.
const nodeOf = (left, right) => sha256(Buffer.of(1), left, right);
const splitOf = (length) => 2 ** Math.floor(Math.log2(length - 1));
function rootOf(leaves) {
    if (leaves.length === 1) return leaves[0];
    const split = splitOf(leaves.length);
    return nodeOf(rootOf(leaves.slice(0, split)), rootOf(leaves.slice(split)));
}
function pathOf(index, leaves) {
    if (leaves.length === 1) return [];
    const split = splitOf(leaves.length);
    const [left, right] = [leaves.slice(0, split), leaves.slice(split)];
    return index < split ? [...pathOf(index, left), rootOf(right)] : [...pathOf(index - split, right), rootOf(left)];
}

/** The consistency proof of RFC 6962, section 2.1.2. */
function consistencyOf(size, leaves, isWhole = true) {
    if (size === leaves.length) return isWhole ? [] : [rootOf(leaves)];
    const split = splitOf(leaves.length);
    const [left, right] = [leaves.slice(0, split), leaves.slice(split)];
    return size <= split ? [...consistencyOf(size, left, isWhole), rootOf(right)] : [...consistencyOf(size - split, right, false), rootOf(left)];
}

/** The fold of the entries through one leaf. Each delta here has only activities with no attribute, thus the union is the document. */
function documentOf(leaves, throughSeq = Infinity) {
    const activities = leaves
        .filter(({ subjectId, subjectSeq, delta }) => subjectId === ANALYSIS && subjectSeq <= throughSeq && delta !== undefined)
        .flatMap(({ delta }) => Object.entries(delta.activity ?? {}));
    const document = { prefix: { inflexa: "https://inflexa.ai/prov#" } };
    if (activities.length > 0) document.activity = Object.fromEntries(activities);
    return canonical(document);
}

const saltOf = (subjectId) => hex(sha256(utf8(`the salt of ${subjectId}`)));
const subjectKeyOf = (subjectId) => hex(sha256(utf8("inflexa.ai/prov/subject/v1\n"), unhex(saltOf(subjectId)), utf8(subjectId)));

function appendAll(steps) {
    const leaves = [];
    for (const [leafIndex, item] of steps.entries()) {
        const subjectId = (typeof item === "function" ? item({ head: null, subjectKey: HASH, leaves }) : item).subjectId;
        const head = leaves.findLast((leaf) => leaf.subjectId === subjectId);
        const step = typeof item === "function" ? item({ head, subjectKey: subjectKeyOf(subjectId), leaves }) : item;
        const envelope = envelopeOf(step);
        const nonce = hex(sha256(utf8(`the nonce of ${leafIndex}`)));
        const fields = {
            kind: step.kind,
            subjectKey: subjectKeyOf(subjectId),
            subjectSeq: head === undefined ? 0 : head.subjectSeq + 1,
            prevLeafIndex: head?.leafIndex ?? -1,
            prevLeafHash: head?.leafHash ?? ZEROS,
            commitment: hex(sha256(utf8("inflexa.ai/prov/commitment/v1\n"), unhex(nonce), utf8(envelope))),
            ...step.leaf?.({ leafIndex }),
        };
        const { kind, subjectKey, subjectSeq, prevLeafIndex, prevLeafHash, commitment } = fields;
        const leaf = `${["inflexa.ai/prov/leaf/v1", kind, subjectKey, subjectSeq, prevLeafIndex, prevLeafHash, commitment].join("\n")}\n`;
        leaves.push({ kind, subjectId, delta: step.predicate?.delta, leaf, leafIndex, subjectSeq, envelope, nonce, leafHash: hex(sha256(Buffer.of(0), utf8(leaf))) });
    }
    return leaves;
}

// c2sp.org/signed-note: the key id has the name, a line feed, the byte 1 for Ed25519, and the public key.
const noteKey = (key) => Buffer.concat([Buffer.of(1), unhex(key.publicKeyHex)]);
const noteKeyId = (key, origin = ORIGIN) => sha256(utf8(`${origin}\n`), noteKey(key)).subarray(0, 4);
const policyOf = (key) => `log ${ORIGIN}+${hex(noteKeyId(key))}+${base64(noteKey(key))}\nquorum none\n`;

function noteOf(text, keys) {
    const [origin] = text.split("\n", 1);
    return `${text}\n${keys.map((key) => `— ${origin} ${base64(Buffer.concat([noteKeyId(key, origin), key.sign(utf8(text))]))}\n`).join("")}`;
}

const PAGE = 4;
const pageName = (seq) => `history/${String(seq).padStart(12, "0")}.jsonl`;
const lineOf = ({ leaf, leafIndex, subjectSeq, envelope, nonce }) => canonical({ leaf, leafIndex, subjectSeq, envelope, nonce });
const claimOf = (predicate, keys) => {
    const payload = utf8(canonical(statement("head", predicate)));
    return signed(
        payload,
        keys.map((key) => signatureOf(key, payload)),
    );
};

/** A Statement in an envelope with another payload type. Its signature is valid. */
const otherTypeOf = (kind, predicate, key) => {
    const payload = utf8(canonical(statement(kind, predicate)));
    return canonical({ payload: base64(payload), payloadType: "application/json", signatures: [signatureOf(key, payload, "application/json")] });
};

/** The files of the bundle of `subject`, from a log that holds each step. */
function bundleOf(steps, { logKeys = [key1], claimKeys = logKeys, subject = ANALYSIS } = {}) {
    const leaves = appendAll(steps);
    const hashes = leaves.map(({ leafHash }) => unhex(leafHash));
    const root = rootOf(hashes);
    const checkpoint = noteOf(`${ORIGIN}\n${leaves.length}\n${base64(root)}\n`, logKeys);
    const proofOf = (index) => `c2sp.org/tlog-proof@v1\nindex ${index}\n${[...pathOf(index, hashes).map(base64), ""].join("\n")}\n${checkpoint}`;
    const files = { "manifest.json": '{"format":"inflexa.ai/prov/bundle/v1"}', "checkpoint.txt": checkpoint };
    files["policy.txt"] = policyOf(key1);
    const claims = {};
    const keySubjects = [...new Set(leaves.map(({ subjectId }) => subjectId))].filter((subjectId) => subjectId.startsWith("key:"));
    for (const [folder, subjectId] of [["", subject], ["log/", LOG], ...keySubjects.map((key, n) => [`keys/${n}/`, key])]) {
        const chain = leaves.filter((leaf) => leaf.subjectId === subjectId);
        if (chain.length === 0) continue;
        files[`${folder}subject.json`] = canonical({ salt: saltOf(subjectId), subjectId });
        for (let seq = 0; seq < chain.length; seq += PAGE)
            files[`${folder}${pageName(seq)}`] = chain
                .slice(seq, seq + PAGE)
                .map((leaf) => `${lineOf(leaf)}\n`)
                .join("");
        const last = chain.at(-1);
        files[`${folder}head.tlog-proof`] = proofOf(last.leafIndex);
        claims[folder] = {
            origin: ORIGIN,
            treeSize: leaves.length,
            rootHash: hex(root),
            subjectKey: subjectKeyOf(subjectId),
            subjectSeq: last.subjectSeq,
            leafIndex: last.leafIndex,
            leafHash: last.leafHash,
        };
        files[`${folder}head.intoto.json`] = claimOf(claims[folder], claimKeys);
    }
    const treeOf = (size, keys = logKeys, change = {}) => {
        const { origin, first } = { origin: ORIGIN, first: hashes[0], ...change };
        return noteOf(`${origin}\n${size}\n${base64(rootOf([first, ...hashes.slice(1, size)]))}\n`, keys);
    };
    const consistency = (from, to = leaves.length) => ({
        [`consistency/${from}-${to}.txt`]: consistencyOf(from, hashes.slice(0, to))
            .map((hash) => `${base64(hash)}\n`)
            .join(""),
    });
    return { files, leaves, claims, proofOf, checkpoint, treeOf, consistency };
}

const GOOD = [
    bind(),
    operator("replay", { time: "2026-12-22T10:00:00Z", first: 0, last: 0 }),
    entry(0),
    entry(1, { part: "1/2" }),
    entry(1, { part: "2/2" }),
    snapshot(),
    elsewhere,
    gap({ scope: "run:1", orders: [2] }),
    entry(3),
];

const CONFLICTS = new Set([
    ...["SIGNATURE_WRONG", "CHAIN_BROKEN", "COMMITMENT_WRONG", "PROOF_WRONG", "LEAF_KIND", "LEAF_SUBJECT", "LEAF_ORIGIN", "LEAF_AFTER_CLOSE", "REDACT_RANGE"],
    ...[
        "SNAPSHOT_LEAF",
        "REPLAY_RANGE",
        "KEY_REVOKED",
        "KEY_TWO_OWNERS",
        "EVENT_TWICE",
        "EVENT_PARTS_DIFFER",
        "ORDER_TWICE",
        "HEAD_NOT_NEWEST",
        "HEAD_CLAIM_WRONG",
    ],
    ...["DOCUMENT_DIFFERS", "SNAPSHOT_DIFFERS", "CONSISTENCY_WRONG", "SUCCESSOR_ROOT", "RECOVERY_RANGE"],
]);
const DECLARED = new Set(["DECLARED_LOSS", "DECLARED_SUCCESSOR"]);
function stateOf(reasons) {
    if (reasons.includes("TWO_ROOTS")) return "fork";
    if (reasons.some((code) => CONFLICTS.has(code))) return "conflict";
    if (reasons.some((code) => DECLARED.has(code))) return "declared reset";
    return reasons.length === 0 ? "pass" : "not checked";
}

/** `codes` has the reasons of the questions that have one. */
function resultsOf(codes, questions) {
    const results = {};
    for (const question of questions) {
        const reasons = codes[question] ?? (codes.inclusion === undefined || question === "receipts" ? [] : ["NEEDS_INCLUSION"]);
        results[question] = { state: stateOf(reasons), reasons: [...reasons].sort() };
    }
    return results;
}

const edit = (path, change) => (files) => ({ [path]: change(files[path]) });
const without = (path) => () => ({ [path]: null });
const lines = (text) => text.split("\n").slice(0, -1);
const editLine = (path, at, change) =>
    edit(path, (text) =>
        lines(text)
            .map((line, i) => `${i === at ? canonical(change(JSON.parse(line))) : line}\n`)
            .join(""),
    );
const dropLine = (path, at) =>
    edit(path, (text) =>
        lines(text)
            .filter((_, i) => i !== at)
            .map((line) => `${line}\n`)
            .join(""),
    );
const everywhere = (change) => (files) => Object.fromEntries(Object.entries(files).map(([path, text]) => [path, change(text)]));
const wrongClaimSignature = (text) => text.replace(/"sig":"(.)/, (_, first) => `"sig":"${first === "A" ? "B" : "A"}`);
const claim =
    (change, keys = [key1], folder = "") =>
    (_, { claims }) => ({ [`${folder}head.intoto.json`]: claimOf({ ...claims[folder], ...change }, keys) });
const all =
    (...edits) =>
    (files, built) =>
        Object.assign({}, ...edits.map((make) => make(files, built)));

const PAGE_1 = pageName(0);
const PAGE_2 = pageName(4);
const KEY_PAGE = `keys/0/${PAGE_1}`;
const unknownType = { predicateType: "https://inflexa.ai/prov/entry/v2" };
const twice = (...makers) => ({ signatures: (payload) => makers.map((make) => make(payload)) });
const by = (key) => (payload) => signatureOf(key, payload);
const wrongBy = (key) => (payload) => wrongSignature(key, payload);

const setField = (change) => (text) => canonical({ ...JSON.parse(text), ...change });
/** The wrong forms of the text of an object. */
const textForms = [
    ["another field", setField({ note: "x" })],
    ["a field __proto__", (text) => `{"__proto__":1,${text.slice(1)}`],
    ["a space", (text) => text.replace(":", ": ")],
    ["a field two times", (text) => `${canonical(Object.fromEntries(Object.entries(JSON.parse(text)).slice(0, 1))).slice(0, -1)},${text.slice(1)}`],
    ["another order of the fields", (text) => JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(text)).reverse()))],
];
const formsOf = (fields) => Object.entries(fields).flatMap(([field, type]) => FORMS[type].wrong.map(([form, value]) => [`${field}: ${form}`, { [field]: value }]));
const LINE_FORMS = [
    ...textForms,
    ...formsOf({ leafIndex: "count", subjectSeq: "count", nonce: "hash" }).map(([form, change]) => [form, setField(change)]),
    ["leaf: a number", setField({ leaf: 7 })],
    ["envelope: an object", (text) => canonical({ ...JSON.parse(text), envelope: JSON.parse(JSON.parse(text).envelope) })],
    ["envelope and nonce: null", setField({ envelope: null, nonce: null })],
];
const SUBJECT_FORMS = [...textForms, ...formsOf({ salt: "hash" }).map(([form, change]) => [form, setField(change)]), ["subjectId: a number", setField({ subjectId: 7 })]];
const CLAIM_FORMS = [
    ["another field", { note: "x" }],
    ["a field __proto__", withProto({})],
    ...formsOf({
        origin: "origin",
        treeSize: "countOne",
        rootHash: "hash",
        subjectKey: "hash",
        subjectSeq: "count",
        leafIndex: "count",
        leafHash: "hash",
    }),
    ["a subjectSeq above the leafIndex", { subjectSeq: 8, leafIndex: 7 }],
    ["a leafIndex that is the treeSize", { leafIndex: GOOD.length }],
];

const CLAIM_AS_LEAF = { origin: ORIGIN, treeSize: 2, rootHash: HASH, subjectKey: HASH, subjectSeq: 0, leafIndex: 1, leafHash: HASH };
const wrongFirstHash = (text) => text.replace(/^(index .*\n)(.)/m, (_, line, first) => line + flip(first));
const twoSigners = (...signatures) => [bind(), bind3, entry(0, {}, twice(...signatures)), ofKey(key3, revoke("retired", undefined, twice(wrongBy(key1))))];

/** Each case: the rule, the name, the reasons, the log, and the change of its files or of the trust file. */
const CASES = [
    [
        "The steps",
        "another manifest",
        { inclusion: ["FORMAT_UNSUPPORTED"] },
        GOOD,
        { edit: () => ({ "manifest.json": '{"format":"inflexa.ai/prov/bundle/v2"}' }) },
    ],
    ["The steps", "no manifest", { inclusion: ["FORMAT_UNSUPPORTED"] }, GOOD, { edit: without("manifest.json") }],
    ["The steps", "no checkpoint", { inclusion: ["NO_CHECKPOINT"] }, GOOD, { edit: without("checkpoint.txt") }],
    ["The steps", "a checkpoint that is not a note", { inclusion: ["FILE_UNREADABLE"] }, GOOD, { edit: edit("checkpoint.txt", (text) => text.slice(0, -1)) }],
    ["The signatures", "a bundle of another operator", { inclusion: ["LOG_KEY_UNKNOWN"] }, GOOD, { trust: trustOf([key3, "active"]) }],
    ["The signatures", "a checkpoint of a compromised key", { inclusion: ["LOG_KEY_COMPROMISED"] }, GOOD, { trust: trustOf([key1, "compromised"]) }],
    ["The signatures", "a checkpoint of a lost key", {}, GOOD, { trust: trustOf([key1, "lost"]) }],
    ["The signatures", "a checkpoint and claims of a compromised key and of a good one", {}, GOOD, { logKeys: [key3, key1], trust: ONE_COMPROMISED }],
    [
        "The signatures",
        "a checkpoint with a wrong signature",
        { inclusion: ["SIGNATURE_WRONG"] },
        GOOD,
        { edit: edit("checkpoint.txt", (text) => text.replace(`\n${GOOD.length}\n`, `\n${GOOD.length + 1}\n`)) },
    ],
    ["The signatures", "a policy with another key", {}, GOOD, { edit: () => ({ "policy.txt": policyOf(key3) }) }],

    ["The chain", "no history", { inclusion: ["NO_HISTORY"] }, GOOD, { edit: without(PAGE_1) }],
    ["The chain", "the last page is absent", { inclusion: ["NO_PROOF"], freshness: ["LEAVES_ABSENT"] }, GOOD, { edit: without(PAGE_2) }],
    [
        "The chain",
        "a leaf in the middle of a page is absent",
        { inclusion: ["LEAVES_ABSENT"], completeness: ["PART_ABSENT"] },
        GOOD,
        { edit: dropLine(PAGE_1, 1) },
    ],
    ["The chain", "the last leaf of a page is absent", { inclusion: ["NO_PROOF"], freshness: ["LEAVES_ABSENT"] }, GOOD, { edit: dropLine(PAGE_1, 3) }],
    ["The chain", "the first leaf is absent", { inclusion: ["LEAVES_ABSENT"], completeness: ["ORDER_HOLE"] }, GOOD, { edit: dropLine(PAGE_1, 0) }],
    ["The chain", "the last leaf is absent", { inclusion: ["NO_PROOF"], freshness: ["LEAVES_ABSENT"] }, GOOD, { edit: dropLine(PAGE_2, 1) }],
    [
        "The format of a file",
        "a line that is not JSON",
        { inclusion: ["FILE_UNREADABLE", "NO_PROOF"], freshness: ["LEAVES_ABSENT"] },
        GOOD,
        { edit: edit(PAGE_2, (text) => `${lines(text)[0]}\n{\n`) },
    ],
    [
        "The format of a file",
        "a page with no last line feed",
        { inclusion: ["FILE_UNREADABLE", "NO_PROOF"], freshness: ["LEAVES_ABSENT"] },
        GOOD,
        { edit: edit(PAGE_2, (text) => text.slice(0, -1)) },
    ],
    [
        "The format of a file",
        "an envelope with no nonce",
        { inclusion: ["FILE_UNREADABLE", "NO_PROOF"], freshness: ["LEAVES_ABSENT"] },
        GOOD,
        { edit: editLine(PAGE_2, 1, (line) => withFields(line, { nonce: undefined })) },
    ],
    [
        "The format of a file",
        "a leaf record of another version",
        { inclusion: ["FORMAT_UNSUPPORTED", "NO_PROOF"], freshness: ["LEAVES_ABSENT"] },
        GOOD,
        { edit: editLine(PAGE_2, 1, (line) => ({ ...line, leaf: line.leaf.replace("leaf/v1", "leaf/v2") })) },
    ],
    [
        "The chain",
        "a line with another subjectSeq than its leaf",
        { inclusion: ["CHAIN_BROKEN"] },
        GOOD,
        { edit: editLine(PAGE_1, 1, (line) => ({ ...line, subjectSeq: 7 })) },
    ],
    [
        "The chain",
        "a line with another leafIndex than the next leaf names",
        { inclusion: ["CHAIN_BROKEN"] },
        GOOD,
        { edit: editLine(PAGE_1, 0, (line) => ({ ...line, leafIndex: 1 })) },
    ],
    [
        "The chain",
        "two lines in another order",
        { inclusion: ["CHAIN_BROKEN", "LEAVES_ABSENT"] },
        GOOD,
        { edit: edit(PAGE_1, (text) => [0, 2, 1, 3].map((i) => `${lines(text)[i]}\n`).join("")) },
    ],
    [
        "The chain",
        "a leaf that names another leaf hash",
        { inclusion: ["CHAIN_BROKEN"] },
        [bind(), entry(0), entry(1, {}, { leaf: () => ({ prevLeafHash: HASH }) })],
    ],
    [
        "The chain",
        "a leaf that names its own index",
        { inclusion: ["CHAIN_BROKEN"] },
        [bind(), entry(0), entry(1, {}, { leaf: ({ leafIndex }) => ({ prevLeafIndex: leafIndex }) })],
    ],
    ["The chain", "two subject keys", { inclusion: ["CHAIN_BROKEN"] }, [bind(), entry(0), entry(1, {}, { leaf: () => ({ subjectKey: HASH }) })]],
    ["The chain", "a leaf after a redact", { inclusion: ["CHAIN_BROKEN"] }, [bind(), entry(0), redact(), entry(1)]],
    ["The chain", "a redact as the first leaf", { inclusion: ["CHAIN_BROKEN"] }, [redact()]],

    ["The subject", "no subject", { inclusion: ["SUBJECT_ABSENT"] }, GOOD, { edit: without("subject.json") }],
    [
        "The subject",
        "the subject of another analysis",
        { inclusion: ["LEAF_SUBJECT"] },
        GOOD,
        { edit: edit("subject.json", (text) => text.replace(ANALYSIS_1, ANALYSIS_2)) },
    ],
    ["The subject", "another salt", { inclusion: ["LEAF_SUBJECT"] }, GOOD, { edit: edit("subject.json", (text) => text.replace(saltOf(ANALYSIS), HASH)) }],
    [
        "The subject",
        "a key as the subject of the analysis",
        { inclusion: ["FILE_UNREADABLE"] },
        GOOD,
        { edit: edit("subject.json", (text) => text.replace(ANALYSIS, KEY)) },
    ],

    ["The proof", "no proof", { inclusion: ["NO_PROOF"] }, GOOD, { edit: without("head.tlog-proof") }],
    ["The proof", "a proof of another leaf", { inclusion: ["NO_PROOF"] }, GOOD, { edit: (_, { proofOf }) => ({ "head.tlog-proof": proofOf(7) }) }],
    ["The proof", "a proof with another checkpoint", { inclusion: ["NO_PROOF"] }, GOOD, { edit: edit("head.tlog-proof", (text) => text.slice(0, -1)) }],
    [
        "The proof",
        "a proof with one hash less",
        { inclusion: ["NO_PROOF"] },
        GOOD,
        { edit: edit("head.tlog-proof", (text) => text.replace(/^(index .*\n).*\n/m, "$1")) },
    ],
    [
        "The proof",
        "a proof with a wrong hash",
        { inclusion: ["PROOF_WRONG"] },
        GOOD,
        { edit: edit("head.tlog-proof", wrongFirstHash) },
    ],
    [
        "The proof",
        "a proof that is not a proof",
        { inclusion: ["FILE_UNREADABLE"] },
        GOOD,
        { edit: edit("head.tlog-proof", (text) => text.replace("index 8", "index 08")) },
    ],
    ["The proof", "a wrong extra line", {}, GOOD, { edit: edit("head.tlog-proof", (text) => text.replace("index", "extra AAAA\nindex")) }],

    ["The records", "another nonce", { inclusion: ["COMMITMENT_WRONG"] }, GOOD, { edit: editLine(PAGE_1, 3, (line) => ({ ...line, nonce: HASH })) }],
    ["The records", "a leaf of the kind snapshot with an entry", { inclusion: ["LEAF_KIND"] }, [bind(), entry(0, {}, { leaf: () => ({ kind: "snapshot" }) })]],
    [
        "The records",
        "a leaf of an unknown kind with an entry",
        { inclusion: ["LEAF_KIND"] },
        [bind(), entry(0, {}, { leaf: () => ({ kind: "witness-note" }) })],
    ],
    [
        "The records",
        "a leaf of an unknown kind with an unknown predicate type",
        { authorship: ["RECORD_UNKNOWN"], completeness: ["RECORD_UNKNOWN"] },
        [bind(), entry(0), entry(1, {}, { ...unknownType, leaf: () => ({ kind: "witness-note" }) })],
    ],
    [
        "The records",
        "an entry of a later version",
        { authorship: ["RECORD_UNKNOWN"], completeness: ["RECORD_UNKNOWN"] },
        [bind(), entry(0), entry(1, {}, unknownType)],
    ],
    [
        "The records",
        "an entry with a wrong field",
        { authorship: ["RECORD_UNKNOWN"], completeness: ["RECORD_UNKNOWN"] },
        [bind(), entry(0), entry(1, { order: -1 })],
    ],
    [
        "The records",
        "an envelope that is not an envelope",
        { authorship: ["RECORD_UNKNOWN"], completeness: ["RECORD_UNKNOWN"] },
        [bind(), entry(0), entry(1, {}, { envelope: "{}" })],
    ],
    [
        "The records",
        "an entry with another payload type",
        { authorship: ["RECORD_UNKNOWN"], completeness: ["RECORD_UNKNOWN"] },
        [bind(), entry(0), entry(1, {}, { envelope: otherTypeOf("entry", entry(1).predicate, key2) })],
    ],
    [
        "The records",
        "a head claim as a leaf",
        { inclusion: ["LEAF_KIND"] },
        [bind(), entry(0), entry(1, {}, { envelope: claimOf(CLAIM_AS_LEAF, [key1]) })],
    ],
    [
        "The records",
        "an operator in the chain of the analysis",
        { inclusion: ["LEAF_KIND"] },
        [bind(), entry(0), { ...operator("incident", { incident: "INC-1" }), subjectId: ANALYSIS }],
    ],
    [
        "The records",
        "a redact in the chain of a key",
        { authorship: ["KEY_STATE_NOT_SHOWN", "LEAF_KIND"] },
        [bind(), entry(0), (state) => ({ ...redact()(state), subjectId: KEY })],
    ],
    [
        "The records",
        "a redact in the chain of the log",
        { inclusion: ["LEAF_KIND"] },
        [bind(), entry(0), operator("incident", { incident: "INC-1" }), (state) => ({ ...redact()(state), subjectId: LOG })],
    ],
    ["The records", "an entry of another analysis", { inclusion: ["LEAF_SUBJECT"] }, [bind(), entry(0, { analysisId: ANALYSIS_2 })]],
    ["The records", "an entry of another log", { inclusion: ["LEAF_ORIGIN"] }, [bind(), entry(0, { origin: OTHER_ORIGIN })]],
    ["The records", "a redact with each payload", {}, [bind(), entry(0), redact()]],
    ["The records", "a redact with another subject key", { inclusion: ["REDACT_RANGE"] }, [bind(), entry(0), redact({ subjectKey: HASH })]],
    ["The records", "a redact with another throughSeq", { inclusion: ["REDACT_RANGE"] }, [bind(), entry(0), redact({ throughSeq: 1 })]],
    ["The records", "a redact with another leaf hash", { inclusion: ["REDACT_RANGE"] }, [bind(), entry(0), redact({ throughLeafHash: HASH })]],
    ["The records", "a snapshot with another leaf hash", { inclusion: ["SNAPSHOT_LEAF"] }, [bind(), entry(0), snapshot({ throughLeafHash: HASH })]],
    ["The records", "a snapshot that names itself", { inclusion: ["SNAPSHOT_LEAF"] }, [bind(), entry(0), snapshot({ throughSeq: 1 })]],
    ["The records", "a snapshot as the first leaf", { inclusion: ["SNAPSHOT_LEAF"] }, [bind(), snapshot()]],
    [
        "The records",
        "a snapshot that names an absent leaf",
        { inclusion: ["LEAVES_ABSENT"], completeness: ["ORDER_HOLE"] },
        [bind(), entry(0), snapshot(), entry(1)],
        { edit: dropLine(PAGE_1, 0) },
    ],
    [
        "The records",
        "a payload is absent",
        { inclusion: ["PAYLOAD_ABSENT"], authorship: ["PAYLOAD_ABSENT"], completeness: ["PAYLOAD_ABSENT"] },
        GOOD,
        { edit: editLine(PAGE_1, 3, (line) => withFields(line, { envelope: undefined, nonce: undefined })) },
    ],
    [
        "The records",
        "an erasure",
        {
            inclusion: ["PAYLOAD_REMOVED_DECLARED", "SUBJECT_ABSENT"],
            authorship: ["PAYLOAD_REMOVED_DECLARED"],
            completeness: ["PAYLOAD_REMOVED_DECLARED"],
        },
        [bind(), entry(0), redact()],
        {
            edit: all(
                without("subject.json"),
                editLine(PAGE_1, 0, (line) => withFields(line, { envelope: undefined, nonce: undefined })),
            ),
        },
    ],
    [
        "The records",
        "an erasure that a recorder signed",
        { inclusion: ["PAYLOAD_ABSENT"], authorship: ["LOG_KEY_UNKNOWN", "PAYLOAD_ABSENT"], completeness: ["PAYLOAD_ABSENT"] },
        [bind(), entry(0), redact({}, { signatures: (payload) => [signatureOf(key2, payload)] })],
        { edit: editLine(PAGE_1, 0, (line) => withFields(line, { envelope: undefined, nonce: undefined })) },
    ],
    [
        "The records",
        "a redact of a compromised key",
        {},
        [bind(), entry(0), redact({}, { signatures: (payload) => [signatureOf(key3, payload)] })],
        { trust: ONE_COMPROMISED },
    ],

    [
        "The log",
        "no folder of the log",
        {},
        GOOD,
        {
            edit: (files) =>
                Object.fromEntries(
                    Object.keys(files)
                        .filter((path) => path.startsWith("log/"))
                        .map((path) => [path, null]),
                ),
        },
    ],
    ["The log", "a close as the last leaf", {}, [bind(), entry(0), operator("close")]],
    ["The log", "a leaf after a close", { inclusion: ["LEAF_AFTER_CLOSE"] }, [bind(), operator("close"), entry(0)]],
    [
        "The log",
        "a close that a recorder signed",
        { inclusion: ["LOG_KEY_UNKNOWN"] },
        [bind(), operator("close", {}, { signatures: (payload) => [signatureOf(key2, payload)] }), entry(0)],
    ],
    ["The log", "an operator with an unknown type", {}, [bind(), entry(0), operator("import", { note: 1 })]],
    [
        "The log",
        "a replay that names itself",
        { inclusion: ["REPLAY_RANGE"] },
        [bind(), entry(0), operator("replay", { time: "2026-12-22T10:00:00Z", first: 0, last: 2 })],
    ],
    ["The log", "an absent claim of the log", { inclusion: ["NO_HEAD_CLAIM"] }, GOOD, { edit: without("log/head.intoto.json") }],

    ["The signatures", "an entry of a key of the log", { authorship: ["SIGNER_NOT_BOUND"] }, [bind(), entry(0, {}, twice(by(key1)))]],
    ["The signatures", "an entry with no signature", { authorship: ["SIGNER_NOT_BOUND"] }, [bind(), entry(0, {}, twice())]],
    ["The signatures", "an entry with a wrong signature", { authorship: ["SIGNATURE_WRONG"] }, [bind(), entry(0, {}, twice(wrongBy(key2)))]],
    [
        "The signatures",
        "an entry with a wrong signature and an unknown one",
        { authorship: ["SIGNER_NOT_BOUND"] },
        [bind(), entry(0, {}, twice(wrongBy(key2), by(key3)))],
    ],
    ["The signatures", "an entry with a good signature and an unknown one", {}, [bind(), entry(0, {}, twice(by(key3), by(key2)))]],
    ["The signatures", "an entry with a good signature and a wrong one", {}, [bind(), entry(0, {}, twice(wrongBy(key2), by(key2)))]],
    ["The signatures", "a bind with a good signature and an unknown one", {}, [bind({}, twice(by(key3), by(key1))), entry(0)]],

    ["The signer", "no folder of the key", { authorship: ["SIGNER_NOT_BOUND"], completeness: ["ORDER_HOLE"] }, GOOD, { edit: without(KEY_PAGE) }],
    ["The signer", "a bind after the record", { authorship: ["SIGNER_NOT_BOUND"] }, [entry(0), bind()]],
    ["The signer", "a second bind with the same owner", {}, [bind({ owner: HASH }), bind({ owner: HASH }), entry(0)]],
    ["The signer", "a second bind with another role", { authorship: ["KEY_TWO_OWNERS"] }, [bind(), bind({ role: "cli" }), entry(0)]],
    ["The signer", "a second bind with an owner", { authorship: ["KEY_TWO_OWNERS"] }, [bind(), entry(0), bind({ owner: HASH })]],
    ["The signer", "a revoke as the first leaf", { authorship: ["KEY_REVOKED", "SIGNER_NOT_BOUND"] }, [revoke("retired"), bind(), entry(0)]],
    ["The signer", "a record after a revoke", { authorship: ["KEY_REVOKED"] }, [bind(), revoke("retired"), bind(), entry(0)]],
    ["The signer", "a record before a revoke", {}, [bind(), entry(0), revoke("retired"), bind({ role: "cli" })]],
    ["The signer", "a compromise with no untrusted", { authorship: ["KEY_COMPROMISE_WINDOW"] }, [bind(), entry(0), revoke("compromise")]],
    [
        "The signer",
        "a record at the first untrusted leaf",
        { authorship: ["KEY_COMPROMISE_WINDOW"] },
        [bind(), entry(0), revoke("retired", { origin: ORIGIN, fromLeaf: 1 })],
    ],
    ["The signer", "a record before the first untrusted leaf", {}, [bind(), entry(0), revoke("compromise", { origin: ORIGIN, fromLeaf: 2 })]],
    [
        "The signer",
        "a compromise in another log",
        { authorship: ["KEY_COMPROMISE_WINDOW"] },
        [bind(), entry(0), revoke("compromise", { origin: OTHER_ORIGIN, fromLeaf: 9 })],
    ],
    ["The signer", "another reason and another log", {}, [bind(), entry(0), revoke("retired", { origin: OTHER_ORIGIN, fromLeaf: 0 })]],
    [
        "The signer",
        "a compromise after the end of the key",
        { authorship: ["KEY_COMPROMISE_WINDOW"] },
        [bind(), entry(0), revoke("retired"), revoke("compromise")],
    ],
    ["The signer", "a bind that the key signed itself", { authorship: ["SIGNER_NOT_BOUND"] }, [bind({}, twice(by(key2))), entry(0)]],
    [
        "The signer",
        "a revoke that the key signed itself",
        { authorship: ["KEY_STATE_NOT_SHOWN", "LOG_KEY_UNKNOWN"] },
        [bind(), entry(0), revoke("retired", undefined, twice(by(key2)))],
    ],
    [
        "The signer",
        "a revoke that the bundle does not show",
        { authorship: ["KEY_STATE_NOT_SHOWN", "LEAVES_ABSENT", "NO_PROOF"] },
        [bind(), revoke("retired"), entry(0)],
        { edit: dropLine(KEY_PAGE, 1) },
    ],
    [
        "The signer",
        "no claim of the key",
        { authorship: ["KEY_STATE_NOT_SHOWN", "NO_HEAD_CLAIM"], completeness: ["ORDER_HOLE"] },
        GOOD,
        { edit: without("keys/0/head.intoto.json") },
    ],
    [
        "The signer",
        "two folders of one key",
        { authorship: ["FILE_UNREADABLE", "KEY_STATE_NOT_SHOWN"], completeness: ["ORDER_HOLE"] },
        GOOD,
        {
            edit: (files) =>
                Object.fromEntries(Object.entries(files).flatMap(([path, text]) => (path.startsWith("keys/0/") ? [[path.replace("0", "1"), text]] : []))),
        },
    ],
    [
        "The signer",
        "a damaged folder of a key that no record needs",
        {},
        [bind(), bind3, entry(0, {}, twice(by(key3), by(key2)))],
        { edit: without("keys/1/head.intoto.json") },
    ],

    ["The events", "one event two times", { completeness: ["EVENT_TWICE"] }, [bind(), entry(0), entry(0)]],
    ["The events", "one snapshot two times", { completeness: ["EVENT_TWICE"] }, [bind(), entry(0), snapshot(), snapshot()]],
    [
        "The events",
        "two parts with another scope",
        { completeness: ["EVENT_PARTS_DIFFER"] },
        [bind(), entry(0, { part: "1/2" }), entry(0, { part: "2/2", scope: "run:2" })],
    ],
    [
        "The events",
        "two parts with another order",
        { completeness: ["EVENT_PARTS_DIFFER"] },
        [bind(), entry(0, { part: "1/2" }), entry(1, { eventId: "event-0", part: "2/2" })],
    ],
    ["The events", "two parts with another count", { completeness: ["EVENT_PARTS_DIFFER"] }, [bind(), entry(0, { part: "1/2" }), entry(0, { part: "2/3" })]],
    ["The events", "an absent part", { completeness: ["PART_ABSENT"] }, [bind(), entry(0, { part: "1/2" })]],
    [
        "The events",
        "one part two times and the other part absent",
        { completeness: ["EVENT_TWICE", "PART_ABSENT"] },
        [bind(), entry(0, { part: "1/2" }), entry(0, { part: "1/2" })],
    ],
    ["The events", "an absent part of an event that a gap names", {}, [bind(), entry(0, { part: "1/2" }), gap({ eventId: "event-0", eventIds: ["event-0"] })]],
    [
        "The events",
        "an absent part of the event of a gap with the count 1",
        {},
        [bind(), entry(0, { part: "1/2" }), record("gap", ANALYSIS, { ...event, eventId: "event-0", reason: "lost", count: 1 }, [key2])],
    ],
    [
        "The events",
        "an absent part and a gap with the count 2",
        { completeness: ["PART_ABSENT"] },
        [bind(), entry(0, { part: "1/2" }), record("gap", ANALYSIS, { ...event, eventId: "event-0", reason: "lost", count: 2 }, [key2])],
    ],
    [
        "The events",
        "an absent part of an event that a gap of the log names",
        { authorship: ["SIGNER_NOT_BOUND"], completeness: ["PART_ABSENT"] },
        [bind(), entry(0, { part: "1/2" }), gap({ eventId: "event-0", eventIds: ["event-0"] }, twice(by(key1)))],
    ],
    ["The events", "a scope that starts at 1", { completeness: ["ORDER_HOLE"] }, [bind(), entry(1)]],
    ["The events", "a scope with a hole", { completeness: ["ORDER_HOLE"] }, [bind(), entry(0), entry(2)]],
    [
        "The events",
        "a gap of another scope",
        { completeness: ["ORDER_HOLE"] },
        [bind(), entry(0), entry(2), gap({ eventId: "event-1", eventIds: ["event-1"], scope: "run:2", orders: [0] })],
    ],
    [
        "The events",
        "a gap that the log signed",
        { authorship: ["SIGNER_NOT_BOUND"], completeness: ["ORDER_HOLE"] },
        [bind(), entry(0), entry(2), gap({ eventId: "event-1", eventIds: ["event-1"], scope: "run:1", orders: [1] }, twice(by(key1)))],
    ],
    [
        "The events",
        "a gap after a hole",
        { completeness: ["ORDER_HOLE"] },
        [bind(), entry(0), gap({ scope: "run:1", orders: [2] })],
    ],
    [
        "The events",
        "a gap at the end of a scope that the log signed",
        { authorship: ["SIGNER_NOT_BOUND"], completeness: ["ORDER_HOLE"] },
        [bind(), entry(0), gap({ eventId: "event-1", eventIds: ["event-1"], scope: "run:1", orders: [1] }, twice(by(key1)))],
    ],
    [
        "The events",
        "an entry with a number of a gap",
        {},
        [bind(), entry(0), gap({ eventId: "event-1", eventIds: ["event-1"], scope: "run:1", orders: [1] }), entry(1)],
    ],
    ["The events", "two events with one order", { completeness: ["ORDER_TWICE"] }, [bind(), entry(0), entry(0, { eventId: "other" })]],
    [
        "The events",
        "an entry with a wrong signature has its place",
        { authorship: ["SIGNATURE_WRONG"] },
        [bind(), entry(0, {}, twice(wrongBy(key2))), entry(1)],
    ],

    ["The head claim of a folder", "no claim", { freshness: ["NO_HEAD_CLAIM"] }, GOOD, { edit: without("head.intoto.json") }],
    ["The head claim of a folder", "a claim that is not a claim", { freshness: ["FILE_UNREADABLE"] }, GOOD, { edit: claim({ treeSize: 0 }) }],
    ["The head claim of a folder", "a claim of an unknown key", { freshness: ["LOG_KEY_UNKNOWN"] }, GOOD, { edit: claim({}, [key2]) }],
    ["The head claim of a folder", "a claim that is not an envelope", { freshness: ["FILE_UNREADABLE"] }, GOOD, { edit: () => ({ "head.intoto.json": "{}" }) }],
    [
        "The head claim of a folder",
        "a claim with another payload type",
        { freshness: ["FILE_UNREADABLE"] },
        GOOD,
        { edit: (_, { claims }) => ({ "head.intoto.json": otherTypeOf("head", claims[""], key1) }) },
    ],
    [
        "The head claim of a folder",
        "a claim with another payload type and an unknown key",
        { freshness: ["LOG_KEY_UNKNOWN"] },
        GOOD,
        { edit: (_, { claims }) => ({ "head.intoto.json": otherTypeOf("head", claims[""], key2) }) },
    ],
    ["The head claim of a folder", "a claim that is not a claim and an unknown key", { freshness: ["LOG_KEY_UNKNOWN"] }, GOOD, { edit: claim({ treeSize: 0 }, [key2]) }],
    ["The head claim of a folder", "a claim of a compromised key", { freshness: ["LOG_KEY_COMPROMISED"] }, GOOD, { edit: claim({}, [key3]), trust: ONE_COMPROMISED }],
    [
        "The head claim of a folder",
        "a claim with a wrong signature",
        { freshness: ["SIGNATURE_WRONG"] },
        GOOD,
        { edit: edit("head.intoto.json", wrongClaimSignature) },
    ],
    ["The head claim of a folder", "a claim for another log", { freshness: ["NO_HEAD_CLAIM"] }, GOOD, { edit: claim({ origin: OTHER_ORIGIN }) }],
    ["The head claim of a folder", "a claim for another tree", { freshness: ["NO_HEAD_CLAIM"] }, GOOD, { edit: claim({ treeSize: 20, rootHash: HASH }) }],
    ["The head claim of a folder", "a claim for another subject", { freshness: ["NO_HEAD_CLAIM"] }, GOOD, { edit: claim({ subjectKey: HASH }) }],
    ["The head claim of a folder", "a claim with another root", { freshness: ["HEAD_CLAIM_WRONG"] }, GOOD, { edit: claim({ rootHash: HASH }) }],
    ["The head claim of a folder", "a claim that names an earlier leaf", { freshness: ["HEAD_CLAIM_WRONG"] }, GOOD, { edit: claim({ subjectSeq: 4, leafIndex: 7 }) }],
    ["The head claim of a folder", "a claim with another index", { freshness: ["HEAD_CLAIM_WRONG"] }, GOOD, { edit: claim({ leafIndex: 7 }) }],
    ["The head claim of a folder", "a claim with another leaf hash", { freshness: ["HEAD_CLAIM_WRONG"] }, GOOD, { edit: claim({ leafHash: HASH }) }],
    [
        "The head claim of a folder",
        "an old history with its proof",
        { freshness: ["HEAD_NOT_NEWEST"] },
        GOOD,
        { edit: all(dropLine(PAGE_2, 1), (_, { proofOf }) => ({ "head.tlog-proof": proofOf(7) })) },
    ],
    ["The head claim of a folder", "a claim with another subjectSeq", { freshness: ["HEAD_CLAIM_WRONG"] }, GOOD, { edit: claim({ subjectSeq: 4 }) }],
    [
        "The chain",
        "a leaf after a redact and after an absent leaf",
        { inclusion: ["CHAIN_BROKEN"], completeness: ["ORDER_HOLE"] },
        [bind(), entry(0), redact(), entry(1), entry(2)],
        { edit: dropLine(PAGE_1, 2) },
    ],
    [
        "The proof",
        "a leaf that is not in the tree of the checkpoint",
        { inclusion: ["NO_PROOF"] },
        GOOD,
        {
            edit: all(
                editLine(PAGE_2, 1, (line) => ({ ...line, leafIndex: 24 })),
                edit("head.tlog-proof", (text) => text.replace("index 8", "index 24")),
            ),
        },
    ],
    [
        "The subject",
        "another log as the subject of the log",
        { inclusion: ["FILE_UNREADABLE"] },
        GOOD,
        { edit: edit("log/subject.json", (text) => text.replace(LOG, `log:${OTHER_ORIGIN}`)) },
    ],
    [
        "The subject",
        "an analysis as the subject of a key",
        { authorship: ["FILE_UNREADABLE", "KEY_STATE_NOT_SHOWN"], completeness: ["ORDER_HOLE"] },
        GOOD,
        { edit: edit("keys/0/subject.json", (text) => text.replace(KEY, ANALYSIS)) },
    ],
    [
        "The steps",
        "a wrong leafIndex and no proof",
        { inclusion: ["NO_PROOF"] },
        [bind(), entry(0), revoke("retired")],
        { edit: all(without("head.tlog-proof"), editLine(PAGE_1, 0, (line) => ({ ...line, leafIndex: 7 }))) },
    ],
    [
        "The steps",
        "conflicts of the signers and of the events, and no proof",
        { inclusion: ["NO_PROOF"] },
        [bind(), entry(0, {}, twice(wrongBy(key2))), entry(0, { eventId: "other" })],
        { edit: without("head.tlog-proof") },
    ],
    [
        "The steps",
        "a close with a wrong leafIndex and no proof of its folder",
        { inclusion: ["NO_PROOF"] },
        [bind(), entry(0), operator("close")],
        { edit: all(without("log/head.tlog-proof"), editLine(`log/${PAGE_1}`, 0, (line) => ({ ...line, leafIndex: 1 }))) },
    ],
    [
        "The steps",
        "an entry of another log and no proof",
        { inclusion: ["NO_PROOF"] },
        [bind(), entry(0, { origin: OTHER_ORIGIN })],
        { edit: without("head.tlog-proof") },
    ],
    [
        "The steps",
        "a revoke with a wrong signature",
        { authorship: ["KEY_STATE_NOT_SHOWN", "SIGNATURE_WRONG"] },
        [bind(), entry(0), revoke("retired", undefined, twice(wrongBy(key1)))],
    ],
    [
        "The steps",
        "a revoke with a wrong signature, and no proof of the key folder",
        { authorship: ["KEY_STATE_NOT_SHOWN", "NO_PROOF"] },
        [bind(), entry(0), revoke("retired", undefined, twice(wrongBy(key1)))],
        { edit: without("keys/0/head.tlog-proof") },
    ],
    [
        "The format of a file",
        "a wrong nonce in a page with no last line feed",
        { inclusion: ["FILE_UNREADABLE"] },
        [bind(), entry(0), entry(1)],
        { edit: (files) => ({ [PAGE_1]: editLine(PAGE_1, 0, (line) => ({ ...line, nonce: HASH }))(files)[PAGE_1].slice(0, -1) }) },
    ],
    [
        "The format of a file",
        "a wrong nonce before a line that is not JSON",
        { inclusion: ["FILE_UNREADABLE", "NO_PROOF"], freshness: ["LEAVES_ABSENT"] },
        [bind(), entry(0), entry(1)],
        { edit: (files) => ({ [PAGE_1]: `${lines(editLine(PAGE_1, 0, (line) => ({ ...line, nonce: HASH }))(files)[PAGE_1])[0]}\n{\n` }) },
    ],
    [
        "The format of a file",
        "a first line that is not JSON",
        { inclusion: ["FILE_UNREADABLE"] },
        GOOD,
        { edit: edit(PAGE_1, (text) => `{\n${text}`) },
    ],
    ["The format of a file", "a page with no line", { inclusion: ["FILE_UNREADABLE"] }, GOOD, { edit: () => ({ [PAGE_1]: "" }) }],
    ["The signatures", "a checkpoint of a retired key", {}, GOOD, { trust: trustOf([key1, "retired"]) }],
    ["The signatures", "a checkpoint and claims of a retired key and of its next key", {}, GOOD, { logKeys: [key3, key1], trust: trustOf([key3, "retired"], [key1, "active"]) }],
    [
        "The signatures",
        "a checkpoint with a wrong signature of a compromised key",
        { inclusion: ["LOG_KEY_COMPROMISED"] },
        GOOD,
        { edit: edit("checkpoint.txt", (text) => text.replace(`\n${GOOD.length}\n`, `\n${GOOD.length + 1}\n`)), trust: trustOf([key1, "compromised"]) },
    ],
    [
        "The signatures",
        "a checkpoint with a wrong signature of a compromised key and a good one",
        {},
        GOOD,
        { logKeys: [key3, key1], edit: everywhere((text) => text.replace(/(\n\n— \S+ \S{20})(.)/, (_, before, digit) => before + (digit === "A" ? "B" : "A"))), trust: ONE_COMPROMISED },
    ],
    [
        "The signatures",
        "a claim of an unknown key and of a compromised one",
        { freshness: ["LOG_KEY_UNKNOWN"] },
        GOOD,
        { edit: claim({}, [key2, key3]), trust: ONE_COMPROMISED },
    ],
    [
        "The signatures",
        "a claim of a compromised key and of an unknown one",
        { freshness: ["LOG_KEY_COMPROMISED"] },
        GOOD,
        { edit: claim({}, [key3, key2]), trust: ONE_COMPROMISED },
    ],
    [
        "The records",
        "an entry of another log with no good signature",
        { inclusion: ["LEAF_ORIGIN"], authorship: ["SIGNER_NOT_BOUND"] },
        [bind(), entry(0, { origin: OTHER_ORIGIN }, twice(by(key1)))],
    ],
    [
        "The records",
        "a head claim with a wrong field as a leaf",
        { authorship: ["RECORD_UNKNOWN"], completeness: ["RECORD_UNKNOWN"] },
        [bind(), entry(0), entry(1, {}, { envelope: claimOf({ origin: ORIGIN, treeSize: 0 }, [key1]) })],
    ],
    [
        "The records",
        "a head claim with another payload type as a leaf",
        { authorship: ["RECORD_UNKNOWN"], completeness: ["RECORD_UNKNOWN"] },
        [bind(), entry(0), entry(1, {}, { envelope: otherTypeOf("head", CLAIM_AS_LEAF, key1) })],
    ],
    [
        "The log",
        "an operator of a later version",
        { inclusion: ["RECORD_UNKNOWN"] },
        [bind(), entry(0), operator("incident", { incident: "INC-1" }, { predicateType: "https://inflexa.ai/prov/operator/v2" })],
    ],
    ["The signer", "a record between two revokes", { authorship: ["KEY_REVOKED"] }, [bind(), revoke("retired"), entry(0), revoke("retired")]],
    [
        "The signer",
        "two untrusted leaves, the smallest one first",
        { authorship: ["KEY_COMPROMISE_WINDOW"] },
        [bind(), entry(0), revoke("compromise", { origin: ORIGIN, fromLeaf: 1 }), revoke("retired", { origin: ORIGIN, fromLeaf: 9 })],
    ],
    [
        "The signer",
        "a bind of another key in a key folder",
        { authorship: ["KEY_STATE_NOT_SHOWN", "LEAF_SUBJECT"] },
        [bind(), { ...bind3, subjectId: KEY }, entry(0), entry(1, {}, twice(by(key3)))],
    ],
    [
        "The events",
        "a gap between two events with one order",
        { completeness: ["ORDER_TWICE"] },
        [bind(), entry(0), gap({ scope: "run:1", orders: [0] }), entry(0, { eventId: "other" })],
    ],
    ["The events", "an event with no part, and its part 1/2", { completeness: ["EVENT_TWICE"] }, [bind(), entry(0), entry(0, { part: "1/2" })]],
    [
        "The events",
        "the part 1/2 and the part 1/3",
        { completeness: ["EVENT_TWICE", "PART_ABSENT"] },
        [bind(), entry(0, { part: "1/2" }), entry(0, { part: "1/3" })],
    ],
    [
        "The events",
        "two parts with another count, the larger one first",
        { completeness: ["EVENT_PARTS_DIFFER", "PART_ABSENT"] },
        [bind(), entry(0, { part: "2/3" }), entry(0, { part: "1/2" })],
    ],
    [
        "The head claim of a folder",
        "a claim with a wrong signature of a compromised key",
        { freshness: ["LOG_KEY_COMPROMISED"] },
        GOOD,
        { edit: (files, built) => ({ "head.intoto.json": wrongClaimSignature(claim({}, [key3])(files, built)["head.intoto.json"]) }), trust: ONE_COMPROMISED },
    ],
    [
        "What a bundle does not show",
        "a leaf outside its chain",
        {},
        [bind(), entry(0), { ...entry(7, { eventId: "outside" }, { leaf: () => ({ subjectKey: subjectKeyOf(ANALYSIS) }) }), subjectId: "another chain" }, entry(1)],
    ],
    ["The signer", "an entry of two keys, and a conflict in the folder of the first one", {}, twoSigners(by(key3), by(key2))],
    [
        "The signer",
        "an entry of two keys, a conflict in the folder of the first one, and no claim of the second one",
        { authorship: ["KEY_STATE_NOT_SHOWN", "NO_HEAD_CLAIM"] },
        twoSigners(by(key3), by(key2)),
        { edit: without("keys/0/head.intoto.json") },
    ],
    [
        "The signer",
        "an entry with a wrong signature, and a second key with a conflict and no proof in its folder",
        { authorship: ["KEY_STATE_NOT_SHOWN", "NO_PROOF"] },
        twoSigners(wrongBy(key2), by(key3)),
        { edit: without("keys/1/head.tlog-proof") },
    ],
    [
        "The events",
        "the part 1/2 and the part 3/3",
        { completeness: ["EVENT_PARTS_DIFFER", "PART_ABSENT"] },
        [bind(), entry(0, { part: "1/2" }), entry(0, { part: "3/3" })],
    ],
    [
        "The log",
        "an operator with an unknown type for another log",
        { inclusion: ["LEAF_ORIGIN", "LEAF_SUBJECT"] },
        [bind(), entry(0), operator("import", { origin: OTHER_ORIGIN })],
    ],
    [
        "The log",
        "an operator with an unknown type that a recorder signed",
        { inclusion: ["LOG_KEY_UNKNOWN"] },
        [bind(), entry(0), operator("import", {}, twice(by(key2)))],
    ],
    ["The log", "a leaf after a close, and no history of the log", {}, [bind(), operator("close"), entry(0)], { edit: without(`log/${PAGE_1}`) }],
    [
        "The subject",
        "an analysis id that is not a UUID",
        { inclusion: ["LEAF_SUBJECT"] },
        GOOD,
        { edit: edit("subject.json", (text) => text.replace(ANALYSIS_1, "ABC")) },
    ],
    [
        "The subject",
        "a key id that is not a thumbprint",
        { authorship: ["KEY_STATE_NOT_SHOWN", "LEAF_SUBJECT"], completeness: ["ORDER_HOLE"] },
        GOOD,
        { edit: edit("keys/0/subject.json", (text) => text.replace(key2.id, "abc")) },
    ],
    [
        "The records",
        "a head claim of an unknown key as a leaf",
        { inclusion: ["LEAF_KIND"] },
        [bind(), entry(0), entry(1, {}, { envelope: claimOf(CLAIM_AS_LEAF, [key2]) })],
    ],
    [
        "The signatures",
        "a redact with a wrong signature of a compromised key",
        { authorship: ["SIGNATURE_WRONG"] },
        [bind(), entry(0), redact({}, twice(wrongBy(key3)))],
        { trust: ONE_COMPROMISED },
    ],
    [
        "The chain",
        "a line that comes again at the end of a page",
        { inclusion: ["CHAIN_BROKEN", "NO_PROOF"], freshness: ["LEAVES_ABSENT"] },
        GOOD,
        { edit: edit(PAGE_1, (text) => `${text}${lines(text)[1]}\n`) },
    ],
    [
        "The proof",
        "an extra line that is not base64",
        { inclusion: ["FILE_UNREADABLE"] },
        GOOD,
        { edit: edit("head.tlog-proof", (text) => text.replace("index", "extra @\nindex")) },
    ],
    [
        "The steps",
        "a manifest above its maximum",
        { inclusion: ["FORMAT_UNSUPPORTED"] },
        GOOD,
        { edit: edit("manifest.json", (text) => text.padEnd(64 * 1024 + 1)) },
    ],
    [
        "The steps",
        "a wrong signature, and a proof with a wrong hash",
        { inclusion: ["PROOF_WRONG"] },
        [bind(), entry(0, {}, twice(wrongBy(key2)))],
        { edit: edit("head.tlog-proof", wrongFirstHash) },
    ],
    [
        "The steps",
        "a wrong signature, and one more line of another version",
        { inclusion: ["FORMAT_UNSUPPORTED"] },
        [bind(), entry(0, {}, twice(wrongBy(key2)))],
        { edit: edit(PAGE_1, (text) => text + text.replace("leaf/v1", "leaf/v2")) },
    ],
    ...LINE_FORMS.map(([form, change]) => [
        "The format of a file",
        `a line, ${form}`,
        { inclusion: ["FILE_UNREADABLE", "NO_PROOF"], freshness: ["LEAVES_ABSENT"] },
        GOOD,
        { edit: edit(PAGE_2, (text) => `${lines(text)[0]}\n${change(lines(text)[1])}\n`) },
    ]),
    ...SUBJECT_FORMS.map(([form, change]) => [
        "The format of a file",
        `a subject, ${form}`,
        { inclusion: ["FILE_UNREADABLE"] },
        GOOD,
        { edit: edit("subject.json", change) },
    ]),
    ...CLAIM_FORMS.map(([form, change]) => ["The format of a file", `a head claim, ${form}`, { freshness: ["FILE_UNREADABLE"] }, GOOD, { edit: claim(change) }]),
];

/** A `snapshot` of the document through the leaf that it names. */
const namedSnapshot =
    (change = {}, more = {}) =>
    ({ head, leaves }) =>
        snapshot({ sha256: digestOf(documentOf(leaves, change.throughSeq ?? head?.subjectSeq)), ...change }, more)({ head });
const document =
    (throughSeq, change = (text) => text) =>
    (_, { leaves }) => ({ "document.prov.json": change(documentOf(leaves, throughSeq)) });
const together =
    (...edits) =>
    (files, built) =>
        Object.assign({}, ...edits.map((change) => change(files, built)));
const digestOf = (text) => hex(sha256(utf8(text)));
const NO_DOCUMENT = { bytes: ["NO_DOCUMENT"] };
const NO_RECEIPT = { receipts: ["NO_RECEIPT"] };
const NAMED = [bind(), entry(0), namedSnapshot()];
const leafHashOf =
    (seq, make) =>
    ({ head, leaves }) =>
        make(leaves.find(({ subjectId, subjectSeq }) => subjectId === ANALYSIS && subjectSeq === seq)?.leafHash ?? HASH)({ head, leaves });
const LINE_FEED_KEY = { entity: { "a\nb": { "prov:type\nFailed": [["x"]] } } };

/** Another `first` hash gives a tree with another root. */
const OTHER_TREE = { first: unhex(HASH) };
const receipt =
    (size, ...args) =>
    ({ treeOf }) =>
        treeOf(size, ...args);
const proof =
    (...args) =>
    (_, { consistency }) =>
        consistency(...args);
const changedProof =
    (from, change) =>
    (_, { consistency }) =>
        Object.fromEntries(Object.entries(consistency(from)).map(([path, text]) => [path, change(text)]));
const wrongNote = (note) => note.replace(/.{6}\n$/, flip);
const wrongNoteSignature = ({ treeOf }) => wrongNote(treeOf(5));
const ROTATED = trustOf([key1, "retired"], [key3, "active"]);
const lost = (first, last, more = {}) => operator("close", { lost: { first, last } }, more);
const successor = (retired) => operator("successor", { retired: { origin: OTHER_ORIGIN, size: 5, root: HASH, ...retired } });
const treeWith = (origin, size, root) => () => noteOf(`${origin}\n${size}\n${base64(unhex(root))}\n`, [key1]);
const HASH_2 = "cd".repeat(32);
const otherLog = (size, root = HASH) => treeWith(OTHER_ORIGIN, size, root);
const lostTree = (size, root = HASH) => treeWith(ORIGIN, size, root);
const EMPTY_TREE = treeWith(ORIGIN, 0, hex(sha256()));
/** The event with the `order` 1 is absent. */
const HOLE = [bind(), entry(0), entry(2)];

/** The cases of the document and of the receipts. They give the result of each question. */
const LATER_CASES = [
    [
        "The document",
        "the document of the history, and a receipt with its proof",
        {},
        GOOD,
        { edit: together(document(), proof(5)), receipts: [receipt(5)] },
    ],
    ["The document", "no document", { ...NO_DOCUMENT, ...NO_RECEIPT }, GOOD],
    ["The document", "a snapshot of the document as the last leaf", NO_RECEIPT, NAMED, { edit: document() }],
    ["The document", "a gap after the snapshot of the document", NO_RECEIPT, [...NAMED, gap({ scope: "run:1", orders: [1] })], { edit: document() }],
    ["The document", "an entry after the snapshot of the document", { bytes: ["DOCUMENT_BEHIND_HEAD"], ...NO_RECEIPT }, [...NAMED, entry(1)], { edit: document(1) }],
    [
        "The document",
        "an entry between a snapshot and the leaf that it names",
        { bytes: ["DOCUMENT_BEHIND_HEAD"], ...NO_RECEIPT },
        [bind(), entry(0), entry(1), leafHashOf(0, (throughLeafHash) => namedSnapshot({ throughSeq: 0, throughLeafHash }))],
        { edit: document(0) },
    ],
    [
        "The document",
        "the document of the first one of two snapshots",
        { bytes: ["DOCUMENT_BEHIND_HEAD"], ...NO_RECEIPT },
        [...NAMED, entry(1), namedSnapshot({ eventId: "snapshot-2" })],
        { edit: document(1) },
    ],
    [
        "The document",
        "two snapshots of one document",
        NO_RECEIPT,
        [...NAMED, gap({ scope: "run:1", orders: [1] }), namedSnapshot({ eventId: "snapshot-2" })],
        { edit: document() },
    ],
    [
        "The document",
        "two snapshots of one document, and an entry with an empty delta between them",
        NO_RECEIPT,
        [...NAMED, entry(1, { delta: {} }), namedSnapshot({ eventId: "snapshot-2" })],
        { edit: document() },
    ],
    [
        "The document",
        "a snapshot of the document with a wrong signature",
        { authorship: ["SIGNATURE_WRONG"], bytes: ["DOCUMENT_BEHIND_HEAD"], ...NO_RECEIPT },
        [bind(), entry(0), namedSnapshot({}, twice(wrongBy(key2))), entry(1)],
        { edit: document(0) },
    ],
    [
        "The document",
        "one other character",
        { bytes: ["DOCUMENT_DIFFERS"], ...NO_RECEIPT },
        NAMED,
        { edit: document(Infinity, (text) => text.replace("a0", "b0")) },
    ],
    ["The document", "a line feed at the end", { bytes: ["DOCUMENT_DIFFERS"], ...NO_RECEIPT }, NAMED, { edit: document(Infinity, (text) => `${text}\n`) }],
    ["The document", "an older document that no snapshot names", { bytes: ["DOCUMENT_DIFFERS"], ...NO_RECEIPT }, GOOD, { edit: document(0) }],
    [
        "The document",
        "a snapshot that names another document of its entries",
        { bytes: ["SNAPSHOT_DIFFERS"], ...NO_RECEIPT },
        [bind(), entry(0), namedSnapshot({ sha256: digestOf("{}") })],
        { edit: () => ({ "document.prov.json": "{}" }) },
    ],
    [
        "The document",
        "a snapshot of another fold that names the document",
        { bytes: ["FOLD_VERSION_UNKNOWN"], ...NO_RECEIPT },
        [bind(), entry(0), namedSnapshot({ fold: "inflexa.ai/prov/fold/v2" })],
        { edit: document() },
    ],
    [
        "The document",
        "a snapshot of another fold, and a document that no snapshot names",
        { bytes: ["FOLD_VERSION_UNKNOWN"], ...NO_RECEIPT },
        [bind(), entry(0), snapshot({ fold: "inflexa.ai/prov/fold/v2" })],
        { edit: document(Infinity, (text) => text.replace("a0", "b0")) },
    ],
    [
        "The document",
        "a snapshot of another fold, and the document of the history",
        NO_RECEIPT,
        [bind(), entry(0), snapshot({ fold: "inflexa.ai/prov/fold/v2" })],
        { edit: document() },
    ],
    [
        "The document",
        "a copy with no personal data",
        { bytes: ["TRANSFORMED_COPY"], ...NO_RECEIPT },
        [bind(), entry(0), namedSnapshot({ transform: "deidentify" })],
        { edit: document() },
    ],
    [
        "The document",
        "a copy with no personal data that is equal to the document",
        NO_RECEIPT,
        [...NAMED, namedSnapshot({ eventId: "snapshot-2", transform: "deidentify" })],
        { edit: document() },
    ],
    [
        "The document",
        "an entry that no fold accepts",
        { bytes: ["FOLD_REFUSED"], ...NO_RECEIPT },
        [bind(), entry(0), entry(1, { delta: LINE_FEED_KEY })],
        { edit: document() },
    ],
    [
        "The document",
        "an entry that no fold accepts after the leaf of the document",
        { bytes: ["DOCUMENT_BEHIND_HEAD"], ...NO_RECEIPT },
        [...NAMED, entry(1, { delta: LINE_FEED_KEY })],
        { edit: document(1) },
    ],
    [
        "The document",
        "a record of a later version",
        { authorship: ["RECORD_UNKNOWN"], completeness: ["RECORD_UNKNOWN"], bytes: ["RECORD_UNKNOWN"], ...NO_RECEIPT },
        [bind(), entry(0), entry(1, {}, unknownType)],
        { edit: document(0) },
    ],
    [
        "The document",
        "a snapshot of the document with no payload",
        { inclusion: ["PAYLOAD_ABSENT"], authorship: ["PAYLOAD_ABSENT"], completeness: ["PAYLOAD_ABSENT"], ...NO_RECEIPT },
        [...NAMED, entry(1)],
        {
            edit: together(
                document(1),
                editLine(PAGE_1, 1, ({ envelope: _, nonce: __, ...line }) => line),
            ),
        },
    ],
    [
        "The document",
        "a changed document, and a leaf after a close",
        { inclusion: ["LEAF_AFTER_CLOSE"], bytes: ["DOCUMENT_DIFFERS"], ...NO_RECEIPT },
        [bind(), operator("close"), entry(0)],
        { edit: document(Infinity, (text) => `${text} `) },
    ],
    [
        "The document",
        "a snapshot of an unknown signer that names the document of the history with another leaf",
        { authorship: ["SIGNER_NOT_BOUND"], bytes: ["SNAPSHOT_NOT_SIGNED"], ...NO_RECEIPT },
        [
            ...[bind(), entry(0), entry(1)],
            leafHashOf(0, (throughLeafHash) => (state) => namedSnapshot({ sha256: digestOf(documentOf(state.leaves)), throughSeq: 0, throughLeafHash }, twice(by(key3)))(state)),
        ],
        { edit: document() },
    ],
    [
        "The document",
        "a snapshot of the document, and a later one with another leaf and a wrong signature",
        { authorship: ["SIGNATURE_WRONG"], bytes: ["SNAPSHOT_NOT_SIGNED"], ...NO_RECEIPT },
        [
            ...[...NAMED, entry(1)],
            (state) => namedSnapshot({ eventId: "snapshot-2", sha256: digestOf(documentOf(state.leaves, 0)) }, twice(wrongBy(key2)))(state),
        ],
        { edit: document(0) },
    ],
    [
        "The document",
        "two snapshots of one document, and the later one names the lower leaf",
        NO_RECEIPT,
        [
            ...[bind(), entry(0), entry(1, { delta: {} }), namedSnapshot()],
            leafHashOf(0, (throughLeafHash) => namedSnapshot({ eventId: "snapshot-2", throughSeq: 0, throughLeafHash })),
        ],
        { edit: document() },
    ],
    ["The document", "an absent event, and the document of the history", { completeness: ["ORDER_HOLE"], ...NO_RECEIPT }, HOLE, { edit: document() }],
    [
        "The document",
        "an absent event, and another document",
        { completeness: ["ORDER_HOLE"], bytes: ["HISTORY_NOT_COMPLETE"], ...NO_RECEIPT },
        HOLE,
        { edit: document(Infinity, (text) => text.replace("a0", "a1")) },
    ],
    [
        "The document",
        "an absent event, and a snapshot of another document",
        { completeness: ["ORDER_HOLE"], bytes: ["SNAPSHOT_DIFFERS"], ...NO_RECEIPT },
        [...HOLE, namedSnapshot({ sha256: digestOf("{}") })],
        { edit: () => ({ "document.prov.json": "{}" }) },
    ],
    [
        "The document",
        "an absent part of an event, and another document",
        { completeness: ["PART_ABSENT"], bytes: ["HISTORY_NOT_COMPLETE"], ...NO_RECEIPT },
        [bind(), entry(0, { part: "1/2" })],
        { edit: document(Infinity, (text) => text.replace("a0", "b0")) },
    ],
    [
        "The document",
        "an entry of an unknown signer, and the document without it",
        { authorship: ["SIGNER_NOT_BOUND"], bytes: ["DOCUMENT_DIFFERS"], ...NO_RECEIPT },
        [bind(), entry(0), entry(1, {}, twice(by(key3)))],
        { edit: document(0) },
    ],
    [
        "The document",
        "two events with one order, and another document",
        { completeness: ["ORDER_TWICE"], bytes: ["DOCUMENT_DIFFERS"], ...NO_RECEIPT },
        [bind(), entry(0), entry(0, { eventId: "other" })],
        { edit: document(Infinity, (text) => text.replace("a0", "b0")) },
    ],
    [
        "The document",
        "a declared gap, and another document",
        { bytes: ["DOCUMENT_DIFFERS"], ...NO_RECEIPT },
        [bind(), entry(0), gap({ scope: "run:1", orders: [1] })],
        { edit: document(Infinity, (text) => text.replace("a0", "b0")) },
    ],
    ["The document", "an analysis with no entry", NO_RECEIPT, [bind(), gap({ scope: "run:1", orders: [0] })], { edit: document() }],
];
const LATER_RECEIPTS = [
    ["The receipts", "the checkpoint of the bundle", {}, [receipt(9)]],
    ["The receipts", "the first tree of the log", {}, [receipt(1)], { edit: proof(1) }],
    ["The receipts", "a tree with a size that is a power of two", {}, [receipt(8)], { edit: proof(8) }],
    ["The receipts", "two receipts, and one with no proof", { receipts: ["NO_CONSISTENCY_PROOF"] }, [receipt(5), receipt(6)], { edit: proof(5) }],
    ["The receipts", "no consistency proof", { receipts: ["NO_CONSISTENCY_PROOF"] }, [receipt(5)]],
    [
        "The receipts",
        "a consistency proof with one hash less",
        { receipts: ["NO_CONSISTENCY_PROOF"] },
        [receipt(5)],
        { edit: changedProof(5, (text) => text.slice(text.indexOf("\n") + 1)) },
    ],
    [
        "The receipts",
        "a consistency proof with another hash",
        { receipts: ["CONSISTENCY_WRONG"] },
        [receipt(5)],
        { edit: changedProof(5, (text) => flip(text)) },
    ],
    [
        "The receipts",
        "a consistency proof that is not base64",
        { receipts: ["FILE_UNREADABLE"] },
        [receipt(5)],
        { edit: changedProof(5, (text) => `!${text.slice(1)}`) },
    ],
    [
        "The receipts",
        "a consistency proof with a hash of 31 bytes",
        { receipts: ["FILE_UNREADABLE"] },
        [receipt(5)],
        { edit: changedProof(5, (text) => `${base64(Buffer.alloc(31))}${text.slice(text.indexOf("\n"))}`) },
    ],
    [
        "The receipts",
        "a consistency proof with no line feed at its end",
        { receipts: ["FILE_UNREADABLE"] },
        [receipt(5)],
        { edit: changedProof(5, (text) => text.slice(0, -1)) },
    ],
    ["The receipts", "a receipt of another tree, with the proof of this log", { receipts: ["CONSISTENCY_WRONG"] }, [receipt(5, [key1], OTHER_TREE)], { edit: proof(5) }],
    ["The receipts", "two roots of one size", { receipts: ["TWO_ROOTS"] }, [receipt(9, [key1], OTHER_TREE)]],
    [
        "The receipts",
        "two receipts with two roots of one size",
        { receipts: ["CONSISTENCY_WRONG", "TWO_ROOTS"] },
        [receipt(5), receipt(5, [key1], OTHER_TREE)],
        { edit: proof(5) },
    ],
    ["The receipts", "a receipt with a wrong signature", { receipts: ["RECEIPT_UNREADABLE"] }, [wrongNoteSignature], { edit: proof(5) }],
    ["The receipts", "a receipt that is not a note", { receipts: ["RECEIPT_UNREADABLE"] }, [() => "not a note"]],
    ["The receipts", "a receipt of an unknown key", { receipts: ["LOG_KEY_UNKNOWN"] }, [receipt(5, [key3])], { edit: proof(5) }],
    [
        "The receipts",
        "two roots of one size, and one of a compromised key",
        { receipts: ["LOG_KEY_COMPROMISED"] },
        [receipt(9, [key3], OTHER_TREE)],
        { trust: ONE_COMPROMISED },
    ],
    ["The receipts", "an old receipt after a rotation", {}, [receipt(5, [key1])], { edit: proof(5), trust: ROTATED, logKeys: [key3] }],
    ["The receipts", "a checkpoint of two keys, and a receipt of the old one", {}, [receipt(5, [key1])], { edit: proof(5), trust: ROTATED, logKeys: [key1, key3] }],
    ["The receipts", "a receipt of another log", { receipts: ["RECEIPT_OTHER_LOG"] }, [otherLog(5)]],
    ["The receipts", "a receipt of another log with the size of the checkpoint", { receipts: ["RECEIPT_OTHER_LOG"] }, [otherLog(9)]],
    ["The receipts", "a receipt of an empty log", { receipts: ["NO_CONSISTENCY_PROOF"] }, [EMPTY_TREE]],
    [
        "The receipts",
        "a receipt of an empty log, and a checkpoint of the same tree",
        {
            inclusion: ["NO_HEAD_CLAIM", "NO_PROOF"],
            authorship: ["KEY_STATE_NOT_SHOWN", "NO_HEAD_CLAIM", "NO_PROOF"],
            completeness: ["ORDER_HOLE"],
            freshness: ["NO_HEAD_CLAIM"],
            bytes: ["NEEDS_INCLUSION"],
        },
        [EMPTY_TREE],
        { edit: () => ({ "checkpoint.txt": EMPTY_TREE() }) },
    ],
    ["The receipts", "a receipt, and no manifest", { inclusion: ["FORMAT_UNSUPPORTED"], bytes: ["NEEDS_INCLUSION"], receipts: ["NEEDS_INCLUSION"] }, [receipt(9)], { edit: without("manifest.json") }],
    [
        "The receipts",
        "a good receipt, and a checkpoint with a wrong signature",
        { inclusion: ["SIGNATURE_WRONG"], bytes: ["NEEDS_INCLUSION"], receipts: ["NEEDS_INCLUSION"] },
        [receipt(9)],
        { edit: ({ "checkpoint.txt": text }) => ({ "checkpoint.txt": wrongNote(text) }) },
    ],
    [
        "The receipts",
        "a good receipt, and an absent payload",
        { inclusion: ["PAYLOAD_ABSENT"], authorship: ["PAYLOAD_ABSENT"], completeness: ["PAYLOAD_ABSENT", "ORDER_HOLE"], bytes: ["NEEDS_INCLUSION"] },
        [receipt(9)],
        { edit: editLine(PAGE_1, 0, ({ envelope: _, nonce: __, ...line }) => line) },
    ],
].map(([rule, name, codes, receipts, opts = {}]) => [rule, name, { ...NO_DOCUMENT, ...codes }, GOOD, { ...opts, receipts }]);
/** A receipt of the size 9 of the full log, for a bundle that only shows the first 5 leaves. */
const NEWER = { size: 5, receipts: [receipt(9)] };
const LATER_LOG = [
    [
        "The steps",
        "no manifest, and no receipt",
        { inclusion: ["FORMAT_UNSUPPORTED"], bytes: ["NEEDS_INCLUSION"], ...NO_RECEIPT },
        GOOD,
        { edit: without("manifest.json") },
    ],
    [
        "The subject",
        "an id with a line feed, and no payload",
        { inclusion: ["PAYLOAD_ABSENT"], authorship: ["PAYLOAD_ABSENT"], completeness: ["PAYLOAD_ABSENT"], bytes: ["NEEDS_INCLUSION"], ...NO_RECEIPT },
        [bind(), { ...entry(0), subjectId: "analysis:x\nforged" }],
        { subject: "analysis:x\nforged", edit: editLine(PAGE_1, 0, ({ envelope: _, nonce: __, ...line }) => line) },
    ],
    ["The receipts", "a newer receipt with its proof", {}, GOOD, { ...NEWER, edit: proof(5, 9) }],
    ["The receipts", "a newer receipt with no proof", { receipts: ["NO_CONSISTENCY_PROOF"] }, GOOD, NEWER],
    ["The log", "a lost range, and two roots of one size", { receipts: ["DECLARED_LOSS"] }, [bind(), entry(0), lost(2, 4)], { receipts: [receipt(3, [key1], OTHER_TREE)] }],
    ["The log", "a lost range, and a larger receipt", { receipts: ["DECLARED_LOSS"] }, [bind(), entry(0), lost(2, 4)], { receipts: [lostTree(5)] }],
    ["The log", "a lost range that ends before the receipt", { receipts: ["NO_CONSISTENCY_PROOF"] }, [bind(), entry(0), lost(2, 4)], { receipts: [lostTree(6)] }],
    ["The log", "a lost range after the receipt", { receipts: ["NO_CONSISTENCY_PROOF"] }, [bind(), entry(0), lost(2, 4)], { receipts: [receipt(2)] }],
    ["The log", "a lost range, and a receipt with its proof", {}, [bind(), entry(0), lost(1, 4)], { receipts: [receipt(2)], edit: proof(2) }],
    [
        "The log",
        "a lost range, and a wrong proof",
        { receipts: ["DECLARED_LOSS"] },
        [bind(), entry(0), lost(1, 4)],
        { receipts: [receipt(2)], edit: changedProof(2, (text) => flip(text)) },
    ],
    [
        "The log",
        "a lost range, and a lost receipt with the proof of this log",
        { receipts: ["DECLARED_LOSS"] },
        [bind(), entry(0), operator("incident", { incident: "INC-1" }), lost(2, 6)],
        { receipts: [lostTree(3)], edit: proof(3) },
    ],
    [
        "The log",
        "a lost range, and a proof that is not in its format",
        { receipts: ["DECLARED_LOSS"] },
        [bind(), entry(0), lost(1, 4)],
        { receipts: [receipt(2)], edit: changedProof(2, (text) => `!${text.slice(1)}`) },
    ],
    [
        "The log",
        "a lost range, and two roots of a size that this log never had",
        { receipts: ["DECLARED_LOSS", "TWO_ROOTS"] },
        [bind(), entry(0), lost(2, 6)],
        { receipts: [lostTree(5), lostTree(5, HASH_2)] },
    ],
    [
        "The log",
        "a lost range, and three roots of one size",
        { receipts: ["TWO_ROOTS"] },
        [bind(), entry(0), lost(2, 6)],
        { receipts: [lostTree(3), lostTree(3, HASH_2)] },
    ],
    [
        "The log",
        "a lost range, a lost receipt, and a receipt of this log with the same size",
        { receipts: ["DECLARED_LOSS"] },
        [bind(), entry(0), operator("incident", { incident: "INC-1" }), lost(2, 6)],
        { receipts: [lostTree(3), receipt(3)], edit: proof(3) },
    ],
    [
        "The log",
        "a lost range, two lost receipts, and a receipt of this log with the same size",
        { receipts: ["DECLARED_LOSS", "TWO_ROOTS"] },
        [bind(), entry(0), operator("incident", { incident: "INC-1" }), lost(2, 6)],
        { receipts: [lostTree(3), receipt(3), lostTree(3, HASH_2)], edit: proof(3) },
    ],
    [
        "The log",
        "a lost range, two lost receipts of one size, and the proof of this log",
        { receipts: ["DECLARED_LOSS"] },
        [bind(), entry(0), operator("incident", { incident: "INC-1" }), lost(2, 6)],
        { receipts: [lostTree(3), lostTree(3, HASH_2)], edit: proof(3) },
    ],
    [
        "The log",
        "a lost range of a wrong signer, and two roots of one size",
        { inclusion: ["LOG_KEY_UNKNOWN"], receipts: ["TWO_ROOTS"] },
        [bind(), entry(0), lost(2, 4, twice(by(key2)))],
        { receipts: [receipt(3, [key1], OTHER_TREE)] },
    ],
    [
        "The log",
        "a lost range with no proof, and a larger receipt",
        { inclusion: ["NO_PROOF"], freshness: ["NEEDS_INCLUSION"], receipts: ["NO_CONSISTENCY_PROOF"] },
        [bind(), entry(0), lost(2, 4)],
        { receipts: [lostTree(5)], edit: without("log/head.tlog-proof") },
    ],
    [
        "The log",
        "a lost range, and two roots of one size in another log",
        { receipts: ["RECEIPT_OTHER_LOG", "TWO_ROOTS"] },
        [bind(), entry(0), lost(2, 4)],
        { receipts: [otherLog(3), otherLog(3, HASH_2)] },
    ],
    [
        "The log",
        "a replay of the second one of three entries, and of a gap",
        NO_RECEIPT,
        [
            ...[bind(), entry(0), entry(1), gap({ scope: "run:1", orders: [2] })],
            ...[operator("replay", { time: "2026-12-22T10:00:00Z", first: 2, last: 3 }), entry(3)],
        ],
    ],
    ["The log", "a replay that ends with an entry", NO_RECEIPT, [bind(), entry(0), entry(1), operator("replay", { time: "2026-12-22T10:00:00Z", first: 1, last: 2 })]],
    [
        "The log",
        "a lost range, and a receipt before it with no proof",
        { receipts: ["DECLARED_LOSS", "NO_CONSISTENCY_PROOF"] },
        [bind(), entry(0), lost(2, 4)],
        { receipts: [receipt(2), lostTree(5)] },
    ],
    ["The log", "a successor, and a receipt of the old log", { receipts: ["DECLARED_SUCCESSOR"] }, [successor(), bind(), entry(0)], { receipts: [otherLog(5)] }],
    ["The log", "a successor, and an older receipt of the old log", { receipts: ["DECLARED_SUCCESSOR"] }, [successor(), bind(), entry(0)], { receipts: [otherLog(3, HASH_2)] }],
    ["The log", "a successor with another root for the receipt", { receipts: ["SUCCESSOR_ROOT"] }, [successor({ root: HASH_2 }), bind(), entry(0)], { receipts: [otherLog(5)] }],
    [
        "The log",
        "a successor, and two roots of one size of the old log",
        { receipts: ["DECLARED_SUCCESSOR", "SUCCESSOR_ROOT", "TWO_ROOTS"] },
        [successor(), bind(), entry(0)],
        { receipts: [otherLog(5), otherLog(5, HASH_2)] },
    ],
    ["The log", "a successor of another log than the receipt", { receipts: ["RECEIPT_OTHER_LOG"] }, [successor({ origin: `${OTHER_ORIGIN}-2` }), bind(), entry(0)], { receipts: [otherLog(5)] }],
    ["The log", "a successor that names its own log", {}, [successor({ origin: ORIGIN }), bind(), entry(0)], { receipts: [receipt(2)], edit: proof(2) }],
    [
        "The log",
        "a close as the last leaf, with a document and a receipt",
        { bytes: [] },
        [bind(), entry(0), operator("close")],
        { edit: together(document(), proof(2)), receipts: [receipt(2)] },
    ],
    [
        "The log",
        "a close as the last leaf, with a head claim of two log keys",
        { bytes: [] },
        [bind(), entry(0), operator("close")],
        { edit: together(document(), proof(2)), receipts: [receipt(2)], trust: ROTATED, claimKeys: [key1, key3] },
    ],
    ["The log", "a recovery", NO_RECEIPT, [bind(), entry(0), operator("recovery", { restoredTo: "2026-12-22T10:00:00Z", sizeBefore: 1, sizeAfter: 2, incident: "i-1" })]],
    [
        "The log",
        "a recovery to a size after its own index",
        { inclusion: ["RECOVERY_RANGE"], bytes: ["NO_DOCUMENT"], ...NO_RECEIPT },
        [bind(), entry(0), operator("recovery", { restoredTo: "2026-12-22T10:00:00Z", sizeBefore: 1, sizeAfter: 3, incident: "i-1" })],
    ],
    [
        "The log",
        "a rotation to a key that the trust file does not have",
        { inclusion: ["LOG_KEY_UNKNOWN"], bytes: ["NEEDS_INCLUSION"], receipts: ["NEEDS_INCLUSION"] },
        [bind(), entry(0), operator("rotation", { publicKey: key3.jwk })],
        { logKeys: [key3], receipts: [receipt(3)] },
    ],
    [
        "The signer",
        "an entry of two keys, two folders of the first one, and a conflict in one of them",
        { bytes: ["NO_DOCUMENT"], ...NO_RECEIPT },
        twoSigners(by(key3), by(key2)),
        {
            edit: (files) =>
                Object.fromEntries(
                    Object.entries(files)
                        .filter(([path]) => path.startsWith("keys/1/"))
                        .map(([path, text]) => [path.replace("keys/1/", "keys/2/"), text]),
                ),
        },
    ],
].map(([rule, name, codes, steps, opts = {}]) => [rule, name, { ...NO_DOCUMENT, ...codes }, steps, opts]);

/** Picks one of its arguments, always the same ones for a seed. */
function pickerOf(seed) {
    let state = seed;
    // mulberry32
    const random = () => {
        state = (state + 0x6d2b79f5) | 0;
        let bits = Math.imul(state ^ (state >>> 15), 1 | state);
        bits = (bits + Math.imul(bits ^ (bits >>> 7), 61 | bits)) ^ bits;
        return ((bits ^ (bits >>> 14)) >>> 0) / 2 ** 32;
    };
    return (...items) => items[Math.floor(random() * items.length)];
}

/** The bundles of random logs, the same ones for one seed. A record can be wrong, but each file is as its log gives it. */
export function randomBundles(seed, count) {
    const pick = pickerOf(seed);
    // The document and the receipts have their own numbers, thus they do not change the logs of a seed.
    const pickMore = pickerOf(seed + 1000);
    const signedBy = (...keys) => twice(...keys.map((key) => pick(by, by, by, wrongBy)(key)));
    const ofRecorder = () => signedBy(...pick([key2], [key2, key3], [key3, key2]));
    const ofLog = () => signedBy(...pick([key1], [key1], [key2], [key2, key1]));
    const oneEntry = () => entry(pick(0, 1, 2), pick({}, {}, { part: "1/2" }, { part: "2/2" }, { scope: "run:2" }, { origin: OTHER_ORIGIN }), ofRecorder());
    const oneKeyRecord = () =>
        ofKey(
            pick(key2, key3),
            pick(
                bind({ role: pick("cortex", "cli") }, ofLog()),
                revoke("retired", undefined, ofLog()),
                revoke("compromise", pick(undefined, { origin: ORIGIN, fromLeaf: pick(2, 3, 4) }), ofLog()),
            ),
        );
    const makers = [
        ...[oneEntry, oneEntry, oneKeyRecord, oneKeyRecord, oneKeyRecord],
        () => namedSnapshot({}, ofRecorder()),
        () => gap({ scope: "run:1", orders: [pick(0, 1, 2, 3)] }, ofRecorder()),
        () => redact({}, ofLog()),
        () => operator("close", pickMore({}, { lost: { first: 1, last: 4 } }), ofLog()),
    ];
    const steps = () => Array.from({ length: pick(1, 2, 3, 4) }, () => pick(...makers)());
    return Array.from({ length: count }, () => {
        const { files, leaves, treeOf, consistency } = bundleOf([bind(), bind3, entry(0, {}, ofRecorder()), ...steps()]);
        const named = leaves.filter(({ kind }) => kind === "snapshot").map(({ subjectSeq }) => subjectSeq - 1);
        const document = { "document.prov.json": documentOf(leaves, pickMore(Infinity, 0, ...named)) };
        const size = pickMore(1, 2, 3, leaves.length);
        const proofs = size === leaves.length ? {} : pickMore({}, consistency(size), consistency(size));
        const receipts = pickMore([], [treeOf(size)], [treeOf(size)], [treeOf(size), treeOf(size, [key1], OTHER_TREE)]);
        return { files: { ...files, ...document, ...proofs }, receipts };
    });
}

/**
 * Bundles that each have very much of one kind of content. `kept` is less than the bytes that a verifier needs in memory for it: the
 * live bytes of each part in Node or in Bun, the higher number.
 */
export function heavyBundles() {
    const [LEAF, KEY_STATE, OPERATOR, EVENT, SCOPE, GAP_ID, GAP_ORDER] = [256, 1000, 324, 261, 461, 81, 68];
    const [SECTION, PACKED, RECORD, VALUE, TEXT] = [473, 217, 470, 175, 240];
    const WIDE = "\u0100".repeat(120);
    const LONG = "\u0100".repeat(100_000);
    const many = (count, make) => Array.from({ length: count }, (_, at) => make(at));
    const recordsOf = (section, make) => ({ [section]: Object.fromEntries(many(1000, make)) });
    const entries = (...deltas) => deltas.map((delta, order) => entry(order, { delta }));
    const withoutPayload = (line) => canonical(withFields(JSON.parse(line), { envelope: undefined, nonce: undefined }));
    const activities = recordsOf("activity", (at) => [`a${at}`, {}]);
    const sectionsOf = (name, id) => Object.fromEntries(many(1000, (at) => [name + at, { [id]: {} }]));
    const replays = many(400, () => operator("replay", { time: "2026-12-22T10:00:00Z", first: 0, last: 0 }));
    const listFrom = (first) => ({ entity: { e: { "inflexa:list": many(4000, (at) => first + at) } } });
    const endAt = (text) => ({ activity: { a: { "prov:endTime": text } } });
    const noTime = { activity: { a: {} } };
    const scopes = (name) => many(400, (at) => entry(0, { eventId: `e${at}`, scope: name + at }));
    const noIds = { ...event, eventId: "event-2", reason: "lost", count: 4000, scope: "run:1", orders: many(4000, (at) => at) };
    const otherKey = (at) => testKey("", "", hex(sha256(utf8(`the seed of ${at}`))));
    return [
        ["the keys of one key folder", "inclusion", 200 * (LEAF + KEY_STATE), [...many(200, (at) => bind({ publicKey: otherKey(at).jwk })), entry(0)]],
        ["leaves with no payload", "inclusion", 400 * LEAF, many(400, (at) => entry(at)), withoutPayload],
        ["records of the operator", "inclusion", 400 * (LEAF + OPERATOR), [entry(0), ...replays]],
        ["events", "inclusion", 400 * (LEAF + EVENT), many(400, (at) => entry(at))],
        ["the ids of the events", "inclusion", 400 * (LEAF + EVENT + TEXT), many(400, (at) => entry(at, { eventId: WIDE + at }))],
        ["scopes", "inclusion", 400 * (LEAF + EVENT + SCOPE), scopes("s")],
        ["the names of the scopes", "inclusion", 400 * (LEAF + EVENT + SCOPE + TEXT), scopes(WIDE)],
        ["the ids of a gap", "inclusion", 4000 * GAP_ID, [gap({ eventIds: many(4000, (at) => `e${at}`) })]],
        ["the text of the ids of a gap", "inclusion", 1000 * (GAP_ID + TEXT), [gap({ eventIds: many(1000, (at) => WIDE + at) })]],
        ["the orders of a gap", "inclusion", 4000 * GAP_ORDER, [record("gap", ANALYSIS, noIds, [key2])]],
        ["sections", "bytes", 1000 * SECTION, entries(sectionsOf("s", "a"))],
        ["sections of relations with no name", "bytes", 1000 * SECTION, entries(sectionsOf("s", "_:a"))],
        ["the names of the sections", "bytes", 1000 * (SECTION + TEXT), entries(sectionsOf(WIDE, "a"))],
        ["records", "bytes", 1000 * PACKED, entries(activities)],
        ["relations with no name", "bytes", 1000 * PACKED, entries(recordsOf("used", (at) => [`_:u${at}`, { "prov:entity": `e${at}` }]))],
        ["records of two entries", "bytes", 1000 * RECORD, entries(activities, activities)],
        ["the values of a list of two entries", "bytes", 8000 * VALUE, entries(listFrom(0), listFrom(4000))],
        ["the text of a value", "bytes", 2 * LONG.length, entries(endAt(LONG))],
        ["the text of a value of a later entry", "bytes", 2 * LONG.length, entries(noTime, endAt(LONG))],
        ["the text of a value that replaces another one", "bytes", 2 * LONG.length, entries(noTime, endAt("a"), endAt(LONG))],
    ].map(([name, question, kept, steps, change = (line) => line]) => {
        const { files } = bundleOf([bind(), ...steps]);
        for (const path of Object.keys(files))
            if (path.startsWith("history/"))
                files[path] = lines(files[path])
                    .map((line) => `${change(line)}\n`)
                    .join("");
        return { name, question, kept, files: { ...files, "document.prov.json": "{}" } };
    });
}

/** The signed notes of `count` trees that have one size and different roots, of the log of the bundles or of another log. */
export const treesOf = (count, size, isOfOtherLog = false) =>
    Array.from({ length: count }, (_, at) => treeWith(isOfOtherLog ? OTHER_ORIGIN : ORIGIN, size, hex(sha256(utf8(`root ${at}`))))());

/** A bundle with `count` records of a `replay` that each have a time of very many digits, and with one record in each page of `log/`. */
export function longReplays(count, digits) {
    const time = `2026-12-22T10:00:00.${"0".repeat(digits)}Z`;
    const { files } = bundleOf([bind(), entry(0), ...Array.from({ length: count }, () => operator("replay", { time, first: 0, last: 1 }))]);
    const pages = Object.keys(files).filter((path) => path.startsWith("log/history/"));
    const records = pages.flatMap((path) => lines(files[path]));
    return { ...files, ...Object.fromEntries(records.map((line, seq) => [`log/${pageName(seq)}`, `${line}\n`])) };
}

export function bundle() {
    const named = uniqueNames();
    const base = bundleOf(GOOD).files;
    const caseOf =
        (questions) =>
        ([rule, name, codes, steps, { edit: change, trust, receipts, size, ...opts } = {}]) => {
            const full = bundleOf(steps, opts);
            const built = size === undefined ? full : { ...bundleOf(steps.slice(0, size), opts), treeOf: full.treeOf, consistency: full.consistency };
            const files = { ...built.files, ...change?.(built.files, built) };
            const paths = [...new Set([...Object.keys(base), ...Object.keys(files)])].sort();
            const changed = paths.filter((path) => (files[path] ?? null) !== (base[path] ?? null)).map((path) => [path, files[path] ?? null]);
            return {
                name: named(name),
                rule: `The relations of a bundle, ${rule}`,
                trust,
                receipts: receipts?.map((make) => make(built)),
                change: Object.fromEntries(changed),
                results: resultsOf(codes, questions),
            };
        };
    const first = ["inclusion", "authorship", "completeness", "freshness"];
    const cases = [["The steps", "a good bundle", {}, GOOD], ...CASES].map(caseOf(first));
    const later = [...LATER_CASES, ...LATER_RECEIPTS, ...LATER_LOG].map(caseOf([...first, "bytes", "receipts"]));
    return { trust: TRUST, base, cases: [...cases, ...later] };
}

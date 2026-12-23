import { FOLD, DIALECT, ANALYSIS_1, ANALYSIS_2, canonical, envelopeOf, hex, key1, key2, ORIGIN, sha256, statement, unhex, utf8 } from "./lib.mjs";

const HEADER = "inflexa.ai/prov/leaf/v1";
const ZEROS = "0".repeat(64);
const rule = (section) => `Leaf record format, ${section}`;
const CHAIN = rule("chain");
const REDACT = `${CHAIN}; The predicates, redact`;

const subjectKeyOf = (saltHex, subjectId) => hex(sha256(utf8("inflexa.ai/prov/subject/v1\n"), unhex(saltHex), utf8(subjectId)));
const commitmentOf = (nonceHex, envelope) => hex(sha256(utf8("inflexa.ai/prov/commitment/v1\n"), unhex(nonceHex), utf8(envelope)));
const leafHashOf = (record) => hex(sha256(Buffer.of(0), utf8(record)));
const recordOf = ({ kind, subjectKey, subjectSeq, prevLeafIndex, prevLeafHash, commitment }) =>
    `${[HEADER, kind, subjectKey, subjectSeq, prevLeafIndex, prevLeafHash, commitment].join("\n")}\n`;

const SALT_1 = hex(Uint8Array.from({ length: 32 }, (_, i) => i));
const SALT_2 = hex(Uint8Array.from({ length: 32 }, (_, i) => 32 + i));
function nonceOf(n) {
    if (n > 95) throw new Error("a nonce of a vector repeats one byte, and the bytes end at 0xff");
    return (0xa0 + n).toString(16).repeat(32);
}

const ANALYSIS = `analysis:${ANALYSIS_2}`;
const LOG = `log:${ORIGIN}`;
const KEY = `key:${key2.id}`;
const ONE_ENVELOPE = envelopeOf(
    utf8(
        canonical(
            statement("entry", {
                origin: ORIGIN,
                analysisId: ANALYSIS_1,
                eventId: "run-1/started",
                scope: "run:run-1",
                order: 0,
                delta: { activity: { a: {} } },
            }),
        ),
    ),
);

function subjectKeys() {
    const right = (name, saltHex, subjectId, from = rule("subject key")) => ({
        name,
        rule: from,
        saltHex,
        subjectId,
        subjectKey: subjectKeyOf(saltHex, subjectId),
    });
    const wrong = (name, reason, saltHex, subjectId) => ({ name, rule: rule("subject key"), reason, saltHex, subjectId });
    return {
        accept: [
            right("an analysis", SALT_1, ANALYSIS),
            right("the same id under another salt", SALT_2, ANALYSIS),
            right("a key", SALT_1, KEY),
            right("a log", SALT_1, LOG),
            right("an id in uppercase is another id", SALT_1, ANALYSIS.toUpperCase()),
            right("an id with a character outside ASCII", SALT_1, "café"),
            right("the same text in another Unicode normal form is another id", SALT_1, "cafe\u0301"),
            right("the bytes of a commitment vector", SALT_1, "one text", rule("the two tags")),
        ],
        refuse: [
            wrong("a salt of 31 bytes", "salt", SALT_1.slice(0, 62), ANALYSIS),
            wrong("a salt of 33 bytes that gives the digest of a valid pair", "salt", `${SALT_1}${hex(utf8("a"))}`, ANALYSIS.slice(1)),
            wrong("a salt with no bytes", "salt", "", ANALYSIS),
            wrong("an empty id", "subject-id", SALT_1, ""),
        ],
    };
}

function commitments() {
    const right = (name, nonceHex, envelope, from = rule("commitment")) => ({
        name,
        rule: from,
        nonceHex,
        envelope,
        commitment: commitmentOf(nonceHex, envelope),
    });
    const wrong = (name, nonceHex, envelope) => ({ name, rule: rule("commitment"), reason: "nonce", nonceHex, envelope });
    return {
        accept: [
            right("an envelope", nonceOf(0), ONE_ENVELOPE),
            right("the same envelope under another nonce", nonceOf(1), ONE_ENVELOPE),
            right("the same envelope after a space", nonceOf(0), ` ${ONE_ENVELOPE}`),
            right("the bytes of a subject key vector", SALT_1, "one text", rule("the two tags")),
        ],
        refuse: [
            wrong("a nonce of 31 bytes", nonceOf(0).slice(0, 62), ONE_ENVELOPE),
            wrong("a nonce of 33 bytes that gives the digest of a valid pair", `${nonceOf(0)}${hex(utf8("{"))}`, ONE_ENVELOPE.slice(1)),
        ],
    };
}

// The steps of a chain. Each one gets `head`, which gives the newest leaf of a subject.
const analysis = (id) => `analysis:${id}`;
const recorded = (id) => ({ origin: ORIGIN, analysisId: id });
const through = (leaf) => ({ throughSeq: leaf.subjectSeq, throughLeafHash: leaf.leafHash });
const entry =
    (id, order, extra = {}) =>
    () => ({
        kind: "entry",
        subjectId: analysis(id),
        predicate: { ...recorded(id), eventId: `event-${order}`, scope: "run:1", order, delta: { activity: { [`a${order}`]: {} } }, ...extra },
    });
const snapshot = (id) => (head) => ({
    kind: "snapshot",
    subjectId: analysis(id),
    predicate: {
        ...recorded(id),
        eventId: "snapshot-1",
        sha256: "ab".repeat(32),
        ...through(head(analysis(id))),
        fold: FOLD,
        dialect: DIALECT,
        transform: "none",
    },
});
const redact = (id) => (head) => ({
    kind: "redact",
    subjectId: analysis(id),
    predicate: { origin: ORIGIN, subjectKey: head(analysis(id)).subjectKey, ...through(head(analysis(id))), reason: "erasure-request" },
});
const gap = (id) => () => ({
    kind: "gap",
    subjectId: analysis(id),
    predicate: { ...recorded(id), eventId: "event-2", reason: "too-large", eventIds: ["event-2"], scope: "run:1", orders: [2] },
});
const key = (predicate) => () => ({ kind: "key", subjectId: KEY, predicate: { publicKey: key2.jwk, ...predicate } });
const incident = () => ({ kind: "operator", subjectId: LOG, predicate: { origin: ORIGIN, type: "incident", incident: "INC-1" } });
const laterKind = (id) => () => ({ kind: "witness-note", subjectId: analysis(id), predicate: { note: "a kind of a later version" } });

const OPERATOR_KINDS = ["key", "redact", "operator"];

function chains() {
    /** The leaves of a log from the index 0. A new chain gets its own `firstNonce`, thus it changes no nonce of a published chain. */
    function build(firstNonce, steps) {
        const heads = new Map();
        const salts = new Map();
        return steps.map((step, leafIndex) => {
            const { kind, subjectId, predicate } = step((id) => heads.get(id));
            if (!salts.has(subjectId)) salts.set(subjectId, hex(Buffer.alloc(32, 0x10 + salts.size)));
            const saltHex = salts.get(subjectId);
            const nonceHex = nonceOf(firstNonce + leafIndex);
            const envelope = envelopeOf(utf8(canonical(statement(kind, predicate))), OPERATOR_KINDS.includes(kind) ? key1 : key2);
            const head = heads.get(subjectId);
            const fields = {
                kind,
                subjectKey: subjectKeyOf(saltHex, subjectId),
                subjectSeq: head === undefined ? 0 : head.subjectSeq + 1,
                prevLeafIndex: head?.leafIndex ?? -1,
                prevLeafHash: head?.leafHash ?? ZEROS,
                commitment: commitmentOf(nonceHex, envelope),
            };
            const record = recordOf(fields);
            const leaf = { leafIndex, saltHex, subjectId, nonceHex, envelope, ...fields, record, leafHash: leafHashOf(record) };
            heads.set(subjectId, leaf);
            return leaf;
        });
    }

    const right = (name, from, firstNonce, steps) => ({ name, rule: from, leaves: build(firstNonce, steps) });
    const wrong = (name, records, from = CHAIN) => ({ name, rule: from, reason: "chain", records });

    const accept = [
        right("a log with two analyses", `${CHAIN}; RFC 6962 section 2.1`, 0, [
            entry(ANALYSIS_1, 0),
            entry(ANALYSIS_1, 1),
            entry(ANALYSIS_2, 0),
            gap(ANALYSIS_1),
            snapshot(ANALYSIS_2),
            entry(ANALYSIS_1, 3),
        ]),
        right("a leaf with a kind that the reader does not know", `${CHAIN}; ${rule("kind")}`, 6, [
            entry(ANALYSIS_1, 0),
            laterKind(ANALYSIS_1),
            entry(ANALYSIS_1, 1),
        ]),
        right("a leaf of each kind, and a redact at the end of its chain", REDACT, 9, [
            key({ action: "bind", role: "cortex" }),
            incident,
            entry(ANALYSIS_1, 0, { part: "1/2" }),
            entry(ANALYSIS_2, 0),
            entry(ANALYSIS_1, 0, { part: "2/2" }),
            snapshot(ANALYSIS_1),
            redact(ANALYSIS_1),
            entry(ANALYSIS_2, 1),
            key({ action: "revoke", reason: "retired" }),
        ]),
        right("a redact of a chain with one leaf", REDACT, 18, [entry(ANALYSIS_1, 0), redact(ANALYSIS_1)]),
    ];

    const recordsOf = (firstNonce, steps) => build(firstNonce, steps).map((leaf) => leaf.record);
    const afterRedact = recordsOf(20, [entry(ANALYSIS_1, 0), redact(ANALYSIS_1), entry(ANALYSIS_1, 1)]);
    const secondRedact = recordsOf(23, [entry(ANALYSIS_1, 0), redact(ANALYSIS_1), redact(ANALYSIS_1)]);
    const [, onlyRedact] = build(26, [entry(ANALYSIS_1, 0), redact(ANALYSIS_1)]);
    const refuse = [
        ...brokenLinks().map(([name, records]) => wrong(name, records)),
        wrong("an entry after a redact", afterRedact, REDACT),
        wrong("a second redact", secondRedact, REDACT),
        wrong("a redact as the first leaf", [recordOf({ ...onlyRedact, subjectSeq: 0, prevLeafIndex: -1, prevLeafHash: ZEROS })], REDACT),
        wrong("the index of another leaf beside the hash of the previous leaf", wrongIndex()),
    ];
    return { accept, refuse };
}

// The digests of the records below have no envelope and no subject id: a reader of a record sees only 64 digits.
const SUBJECT_1 = "fae837b758342965b9e0f964f5ceadf1706a43c5e3bb6cf44b33f537333d340d";
const SUBJECT_2 = "f5b2a3ed5e919abb0fa8ea5bffe76478e6070e9518b03f63c1c76c711b641f74";
const COMMITMENT_1 = "4fa7be7b188e1aba48d91654be10e70d7ee8cd84a43b886ab6bfbe6a78a3d294";
const COMMITMENT_2 = "30defb426e695cbb7737a0cf80120e257995d7b218c98085b2a191cef9ff711f";
const COMMITMENT_3 = "c7afb944d5417b8b4a96bab35c360a3beac284d9d66334bc47fc8dfc5a928e1c";
const PREVIOUS = "9d34100b62c621768d9895a984e0b589f1462fa9d2e67290df3fdd75e6c92748";

const first = (subjectKey, commitment) => recordOf({ kind: "entry", subjectKey, subjectSeq: 0, prevLeafIndex: -1, prevLeafHash: ZEROS, commitment });
const next = (subjectSeq, prevLeafIndex, previous, commitment) =>
    recordOf({ kind: "entry", subjectKey: SUBJECT_1, subjectSeq, prevLeafIndex, prevLeafHash: leafHashOf(previous), commitment });

function wrongIndex() {
    const mine = first(SUBJECT_1, COMMITMENT_1);
    return [mine, first(SUBJECT_2, COMMITMENT_2), next(1, 1, mine, COMMITMENT_3)];
}

/** Logs whose last leaf does not continue the chain of its subject. */
function brokenLinks() {
    const mine = first(SUBJECT_1, COMMITMENT_1);
    const mineLater = first(SUBJECT_1, COMMITMENT_2);
    const other = first(SUBJECT_2, COMMITMENT_1);
    const otherLater = first(SUBJECT_2, COMMITMENT_2);
    return [
        ["the hash of a leaf that is not the previous leaf", [mine, otherLater, next(1, 0, otherLater, COMMITMENT_3)]],
        ["a previous leaf of another subject", [mine, otherLater, next(1, 1, otherLater, COMMITMENT_3)]],
        ["a sequence with a hole", [other, mineLater, next(2, 1, mineLater, COMMITMENT_3)]],
        ["two leaves that name one previous leaf", [mine, next(1, 0, mine, COMMITMENT_2), next(1, 0, mine, COMMITMENT_3)]],
        ["a second first leaf of one subject", [mine, mineLater]],
        ["a previous leaf that is not in the log yet", [mine, next(1, 1, mine, COMMITMENT_2)]],
        ["a first leaf that names a previous leaf", [other, next(1, 0, other, COMMITMENT_2)]],
    ];
}

function records() {
    const good = { kind: "entry", subjectKey: SUBJECT_1, subjectSeq: 3, prevLeafIndex: 41, prevLeafHash: PREVIOUS, commitment: COMMITMENT_1 };
    const goodRecord = recordOf(good);
    const KNOWN = ["entry", "snapshot", "gap", "key", "redact", "operator"];

    function right(name, section, change) {
        const { kind, ...fields } = { ...good, ...change };
        const record = recordOf({ kind, ...fields });
        return { name, rule: rule(section), kind, kindKnown: KNOWN.includes(kind), ...fields, record, leafHash: leafHashOf(record) };
    }
    const wrong = (name, section, reason, record) => ({ name, rule: rule(section), reason, record });
    const withLine = (line, text) => {
        const lines = goodRecord.split("\n");
        lines[line] = text;
        return lines.join("\n");
    };

    const kinds = ["entry", "snapshot", "gap", "key", "install-head", "legacy", "redact", "operator"];
    const accept = [
        ...kinds.map((kind) => right(`the kind ${kind}`, "kind", { kind })),
        right("a kind that the reader does not know", "kind", { kind: "witness-note" }),
        right("a kind of one letter", "kind", { kind: "a" }),
        right("a kind with two hyphens in sequence", "kind", { kind: "a--b" }),
        right("a kind of 64 characters", "kind", { kind: "k".repeat(64) }),
        right("the first leaf of a subject", "fields that agree", { subjectSeq: 0, prevLeafIndex: -1, prevLeafHash: ZEROS }),
        right("each earlier leaf of the log is of this subject", "fields that agree", { subjectSeq: 42 }),
        right("the previous leaf has the index 0", "fields that agree", { subjectSeq: 1, prevLeafIndex: 0 }),
        right("the largest number", "numbers", { subjectSeq: 2 ** 53 - 1, prevLeafIndex: 2 ** 53 - 1 }),
    ];

    const wrongKinds = [
        ["an empty kind", ""],
        ["a kind with an uppercase letter", "Entry"],
        ["a kind with a space", "install head"],
        ["a kind that starts with a hyphen", "-entry"],
        ["a kind that ends with a hyphen", "entry-"],
        ["a kind of one hyphen", "-"],
        ["a kind with a digit", "entry2"],
        ["a kind with a letter outside ASCII", "entré"],
        ["a kind with a carriage return", "entry\r"],
        ["a kind of 65 characters", "k".repeat(65)],
    ];
    const disagreeing = [
        ["the sequence 0 with a previous leaf", { subjectSeq: 0, prevLeafIndex: 4 }],
        ["the sequence 0 with a previous leaf index and no hash", { subjectSeq: 0, prevLeafIndex: 4, prevLeafHash: ZEROS }],
        ["the sequence 0 with a previous leaf hash and no index", { subjectSeq: 0, prevLeafIndex: -1 }],
        ["the sequence 1 with no previous leaf", { subjectSeq: 1, prevLeafIndex: -1, prevLeafHash: ZEROS }],
        ["a previous leaf with a hash of zeros", { subjectSeq: 1, prevLeafIndex: 4, prevLeafHash: ZEROS }],
        ["more earlier leaves than the log can hold", { subjectSeq: 6, prevLeafIndex: 4 }],
    ];
    const wrongNumbers = [
        ["no digit", ""],
        ["a leading zero", "041"],
        ["a plus sign", "+41"],
        ["a space before it", " 41"],
        ["a space after it", "41 "],
        ["a decimal point", "41.0"],
        ["an exponent", "4e1"],
        ["a hexadecimal number", "0x29"],
        ["a digit outside ASCII", "\u0664\u0661"],
        ["a digit separator", "4_1"],
        ["minus zero", "-0"],
        ["-2", "-2"],
        ["-01", "-01"],
        ["2^53", "9007199254740992"],
        ["2^64 + 41", "18446744073709551657"],
    ];
    const wrongHashes = [
        ["63 digits", (hash) => hash.slice(1)],
        ["65 digits", (hash) => `${hash}0`],
        ["uppercase digits", (hash) => hash.toUpperCase()],
        ["a letter that is not hex", (hash) => `g${hash.slice(1)}`],
        ["a prefix", (hash) => `sha256:${hash}`],
        ["no digit", () => ""],
        ["a space at the end", (hash) => `${hash} `],
    ];
    const refuse = [
        wrong("an empty record", "lines", "lines", ""),
        wrong("no line feed at the end", "lines", "lines", goodRecord.slice(0, -1)),
        wrong("an empty line at the end", "lines", "lines", `${goodRecord}\n`),
        wrong("text after the last line feed", "lines", "lines", `${goodRecord}x`),
        wrong("a line that is missing", "lines", "lines", goodRecord.replace(`${PREVIOUS}\n`, "")),
        wrong("a line that is not defined", "lines", "lines", `${goodRecord}x\n`),
        wrong("the first line of another version", "header", "header", withLine(0, "inflexa.ai/prov/leaf/v2")),
        wrong("the first line in another case", "header", "header", withLine(0, "Inflexa.ai/prov/leaf/v1")),
        wrong("a byte order mark at the start", "header", "header", `\ufeff${goodRecord}`),
        wrong("a carriage return before each line feed", "header", "header", goodRecord.replaceAll("\n", "\r\n")),
        ...wrongKinds.map(([name, kind]) => wrong(name, "kind", "kind", withLine(1, kind))),
        ...disagreeing.map(([name, change]) => wrong(name, "fields that agree", "fields", recordOf({ ...good, ...change }))),
        ...[...wrongNumbers, ["-1", "-1"]].map(([form, text]) => wrong(`subjectSeq: ${form}`, "numbers", "number", withLine(3, text))),
        ...wrongNumbers.map(([form, text]) => wrong(`prevLeafIndex: ${form}`, "numbers", "number", withLine(4, text))),
        ...[
            ["subjectKey", 2],
            ["prevLeafHash", 5],
            ["commitment", 6],
        ].flatMap(([field, line]) => wrongHashes.map(([form, edit]) => wrong(`${field}: ${form}`, "hashes", "hash", withLine(line, edit(good[field]))))),
        { name: "a byte that is not UTF-8 after a correct last line", rule: rule("bytes"), reason: "hash", recordHex: hex(utf8(goodRecord)).replace(/0a$/, "ff0a") },
    ];
    return { accept, refuse };
}

export const leafRecord = () => ({ subjectKeys: subjectKeys(), commitments: commitments(), chains: chains(), records: records() });

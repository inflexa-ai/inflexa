import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { err, errAsync, ok, type Result, type ResultAsync } from "neverthrow";
import { z } from "zod";

import { canonicalText, isWhole, jsonValue, parseCanonical } from "./canonical.js";
import { decodeText, type EnvelopeError, openEnvelope, signEnvelope, type SignEnvelopeError } from "./dsse.js";
import type { LeafKind } from "./leaf_record.js";
import { keyIdOf, publicKeySchema, type TrustedKey } from "./public_key.js";
import type { ProvSigner } from "./signing.js";

/** The entries of the log: the Statement and the predicate of each kind. The rules are in `vectors/README.md`, "The predicates". */

const utf8 = new TextEncoder();
const STATEMENT_TYPE = "https://in-toto.io/Statement/v1";
const TYPE_PREFIX = "https://inflexa.ai/prov/";
const TYPE_SUFFIX = "/v1";

const text = z
    .string()
    .min(1)
    .refine((value) => !/\p{Cc}/u.test(value) && utf8.encode(value).length <= 256);
const word = z.string().regex(/^[a-z](?:[a-z-]{0,62}[a-z])?$/);
export const count = z.int().min(0);
export const hash = z.string().regex(/^[0-9a-f]{64}$/);
export const analysisIdSchema = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
/** Printable ASCII with no space and no plus. Each such text can be the first line of a checkpoint. */
export const originSchema = z.string().regex(/^[!-*,-~]{1,255}$/);
// zod accepts a time with no seconds, and RFC 3339 does not.
const utcTime = z.iso.datetime().regex(/T\d\d:\d\d:\d\d/);
const publicKey = z.strictObject(publicKeySchema.shape);

export type JsonObject = Record<string, unknown>;
const anyObject = z.looseObject({});
/** A JSON object that passes as it is. `z.looseObject` gives a copy, and the copy loses a field `__proto__`. */
export const jsonObject = z.custom<JsonObject>((value) => anyObject.safeParse(value).success);

const part = z
    .string()
    .regex(/^[1-9][0-9]{0,2}\/[1-9][0-9]{0,2}$/)
    .refine((value) => {
        const [index, total] = value.split("/").map(Number);
        return index <= total && total > 1;
    });

/** The list has no maximum, and `z.array` makes an error for each wrong item. Thus this schema stops at the first one. */
const listOf = <T extends z.ZodType>(item: T): z.ZodType<z.infer<T>[]> =>
    z
        .custom<z.infer<T>[]>((value) => Array.isArray(value) && value.length > 0)
        .superRefine((values, context) => {
            const wrong = values.findIndex((value) => !item.safeParse(value).success);
            if (wrong !== -1) context.addIssue({ code: "custom", path: [wrong] });
            else if (new Set(values).size !== values.length) context.addIssue({ code: "custom" });
        });

const event = { origin: originSchema, analysisId: analysisIdSchema, eventId: text };
const operator = { origin: originSchema };
const through = { throughSeq: count, throughLeafHash: hash };

const predicates = {
    entry: z.strictObject({ ...event, scope: text, order: count, part: part.optional(), writer: text.optional(), delta: jsonObject }),
    snapshot: z.strictObject({ ...event, ...through, sha256: hash, fold: text, dialect: text, transform: z.enum(["none", "deidentify"]) }),
    gap: z
        .strictObject({
            ...event,
            reason: word,
            eventIds: listOf(text).optional(),
            count: count.min(1).optional(),
            scope: text.optional(),
            orders: listOf(count).optional(),
        })
        .refine((gap) => (gap.eventIds === undefined) !== (gap.count === undefined), { path: ["count"] })
        .refine((gap) => gap.eventIds === undefined || (gap.eventIds.length === 1) === gap.eventIds.includes(gap.eventId), { path: ["eventIds"] })
        .refine((gap) => gap.orders === undefined || gap.scope !== undefined, { path: ["scope"] })
        .refine((gap) => (gap.orders?.length ?? 0) <= (gap.eventIds?.length ?? gap.count ?? 0), { path: ["orders"] }),
    key: z.discriminatedUnion("action", [
        z.strictObject({ action: z.literal("bind"), publicKey, role: z.enum(["cortex", "cli"]), owner: hash.optional() }),
        z.strictObject({
            action: z.literal("revoke"),
            publicKey,
            reason: word,
            untrusted: z.strictObject({ origin: originSchema, fromLeaf: count }).optional(),
        }),
    ]),
    redact: z.strictObject({ origin: originSchema, subjectKey: hash, ...through, reason: word }),
    operator: z.discriminatedUnion("type", [
        z.strictObject({ ...operator, type: z.literal("recovery"), restoredTo: utcTime, sizeBefore: count, sizeAfter: count, incident: text }),
        z.strictObject({ ...operator, type: z.literal("incident"), incident: text }),
        z.strictObject({ ...operator, type: z.literal("rotation"), publicKey }),
        z.strictObject({
            ...operator,
            type: z.literal("close"),
            lost: z
                .strictObject({ first: count, last: count })
                .refine(({ first, last }) => first <= last)
                .optional(),
        }),
        z.strictObject({ ...operator, type: z.literal("successor"), retired: z.strictObject({ origin: originSchema, size: count, root: hash }) }),
        z
            .strictObject({ ...operator, type: z.literal("replay"), time: utcTime, first: count, last: count })
            .refine(({ first, last }) => first <= last, { path: ["last"] }),
    ]),
} satisfies Record<LeafKind, z.ZodType>;

const operatorTypes: ReadonlySet<unknown> = new Set(predicates.operator.options.map((option) => option.shape.type.value));
const unknownOperator = z.object({ ...operator, type: word });

/** The kind of an entry and its predicate. */
export type ProvStatement = { [K in LeafKind]: { kind: K; predicate: z.infer<(typeof predicates)[K]> } }[LeafKind];

/** `typeKnown` is false for an `operator` record with a type that this reader does not know. Only its `origin` and its `type` have a check. */
export type ReadStatement =
    | (ProvStatement & { typeKnown: true })
    | { kind: "operator"; typeKnown: false; predicate: JsonObject & z.infer<typeof unknownOperator> };

const statementSchema = z.object({
    _type: z.literal(STATEMENT_TYPE),
    subject: z.tuple([z.object({ name: text, digest: z.object({ sha256: hash }) })]),
    predicateType: z.string(),
    predicate: jsonObject,
});

export type StatementError =
    /** The payload is not canonical JSON text, or not a Statement. */
    | { type: "statement" }
    /** The predicate type is not the type of a known kind. */
    | { type: "kind" }
    /** `field` is the path of the first wrong field, for example `publicKey.x`. */
    | { type: "predicate"; field: string };

function fieldOf({ issues: [issue] }: z.ZodError): string {
    return [...issue.path, ...(issue.code === "unrecognized_keys" ? issue.keys.slice(0, 1) : [])].join(".");
}

const isKind = (value: string): value is LeafKind => Object.hasOwn(predicates, value);

function parseStatement(payload: Uint8Array): Result<{ predicateType: string; predicate: JsonObject }, StatementError> {
    const value = parseCanonical(decodeText(payload) ?? "");
    const statement = statementSchema.safeParse(value);
    return statement.success && isWhole(statement.data, value) ? ok(statement.data) : err({ type: "statement" });
}

/** Reads the payload of an entry. */
export function readStatement(payload: Uint8Array): Result<ReadStatement, StatementError> {
    return parseStatement(payload).andThen(({ predicateType, predicate }) => readPredicate(predicateType, predicate));
}

function readPredicate(predicateType: string, predicate: JsonObject): Result<ReadStatement, StatementError> {
    const kind = predicateType.slice(TYPE_PREFIX.length, -TYPE_SUFFIX.length);
    if (predicateType !== `${TYPE_PREFIX}${kind}${TYPE_SUFFIX}` || !isKind(kind)) return err({ type: "kind" });
    if (kind === "operator" && !operatorTypes.has(predicate.type)) {
        const unknown = unknownOperator.safeParse(predicate);
        if (!unknown.success) return err({ type: "predicate", field: fieldOf(unknown.error) });
        return ok({ kind, typeKnown: false, predicate: { ...predicate, ...unknown.data } });
    }
    const parsed = predicates[kind].safeParse(predicate);
    if (!parsed.success) return err({ type: "predicate", field: fieldOf(parsed.error) });
    if (!isWhole(parsed.data, predicate)) return err({ type: "predicate", field: "__proto__" });
    // SAFETY: the schema of `kind` gave the predicate, and the compiler does not connect the two.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a union of kinds loses the relation (see SAFETY)
    return ok({ kind, typeKnown: true, predicate: parsed.data } as ReadStatement);
}

const headClaim = z
    .strictObject({ origin: originSchema, treeSize: count.min(1), rootHash: hash, subjectKey: hash, subjectSeq: count, leafIndex: count, leafHash: hash })
    .refine(({ treeSize, subjectSeq, leafIndex }) => subjectSeq <= leafIndex && leafIndex < treeSize, { path: ["leafIndex"] });

/** The statement of the operator of a log that one leaf is the last one of its subject. The rules are in `vectors/README.md`, "The head claim". */
export type HeadClaim = z.infer<typeof headClaim>;

/** Reads the payload of a head claim. */
export function readHeadClaim(payload: Uint8Array): Result<HeadClaim, StatementError> {
    return parseStatement(payload).andThen(({ predicateType, predicate }): Result<HeadClaim, StatementError> => {
        if (predicateType !== `${TYPE_PREFIX}head${TYPE_SUFFIX}`) return err({ type: "kind" });
        const parsed = headClaim.safeParse(predicate);
        if (!parsed.success) return err({ type: "predicate", field: fieldOf(parsed.error) });
        return isWhole(parsed.data, predicate) ? ok(parsed.data) : err({ type: "predicate", field: "__proto__" });
    });
}

/** `json`: the predicate has no JSON text, a parse changes the text, it is too deep, or it has a string that is not well-formed Unicode. */
export type SignStatementError = { type: "json" } | StatementError | SignEnvelopeError;

/** Signs an entry of the log. The envelope is the text to append, and its exact bytes are what the log commits. */
export function signStatement(signer: ProvSigner, { kind, predicate }: ProvStatement): ResultAsync<string, SignStatementError> {
    return signPredicate(signer, kind, predicate, (payload) =>
        readStatement(payload).andThen((read): Result<ReadStatement, StatementError> =>
            read.typeKnown ? ok(read) : err({ type: "predicate", field: "type" }),
        ),
    );
}

/** Signs a head claim: the text of a `head.intoto.json`. A verifier accepts it only when `signer` has a key of the log. */
export function signHeadClaim(signer: ProvSigner, claim: HeadClaim): ResultAsync<string, SignStatementError> {
    return signPredicate(signer, "head", claim, readHeadClaim);
}

/** `read` is the reader of the predicate. It sees the payload before the signer does. */
function signPredicate(
    signer: ProvSigner,
    name: LeafKind | "head",
    predicate: JsonObject,
    read: (payload: Uint8Array) => Result<unknown, StatementError>,
): ResultAsync<string, SignStatementError> {
    const written = jsonValue(predicate);
    const body = written === null ? null : canonicalText(written);
    if (body === null) return errAsync({ type: "json" });
    // The reader names a wrong `sha256`, thus it must not make the Statement wrong.
    const document = hash.safeParse(name === "snapshot" ? predicate.sha256 : undefined);
    const digest = document.data ?? bytesToHex(sha256(utf8.encode(body)));
    const statement = canonicalText({
        _type: STATEMENT_TYPE,
        subject: [{ name, digest: { sha256: digest } }],
        predicateType: `${TYPE_PREFIX}${name}${TYPE_SUFFIX}`,
        predicate: written,
    });
    if (statement === null) return errAsync({ type: "json" });
    const payload = utf8.encode(statement);
    return read(payload).asyncAndThen((): ResultAsync<string, SignStatementError> => signEnvelope(signer, payload));
}

export type OpenedStatement = ReadStatement & {
    signedBy: TrustedKey[];
    /** The exact text of the Statement. */
    payload: string;
};

/** Opens an entry that one or more of the trusted keys signed. The caller must make sure that a key of `signedBy` can sign the kind. */
export function openStatement(envelope: Uint8Array, trusted: TrustedKey[]): ResultAsync<OpenedStatement, StatementError | EnvelopeError> {
    return openEnvelope(envelope, trusted).andThen(({ signedBy, payload }) =>
        readStatement(payload).map((statement) => ({ ...statement, signedBy, payload: new TextDecoder().decode(payload) })),
    );
}

/** The subject id of the leaf of an entry, or `null` for a `redact`: its predicate names the subject key. */
export function subjectIdOf(statement: ProvStatement | ReadStatement): string | null {
    switch (statement.kind) {
        case "entry":
        case "snapshot":
        case "gap":
            return `analysis:${statement.predicate.analysisId}`;
        case "key":
            return `key:${keyIdOf(statement.predicate.publicKey)}`;
        case "operator":
            return `log:${statement.predicate.origin}`;
        case "redact":
            return null;
    }
}

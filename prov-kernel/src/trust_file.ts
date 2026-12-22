import { vkey, type Vkey } from "@inflexa-ai/tlog";
import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import { originSchema } from "./predicates.js";
import { publicKeyBytes, publicKeySchema } from "./public_key.js";

/** The trust file: the log keys of one environment. The rules are in `vectors/README.md`, "The trust file". */

const trustFileSchema = z.object({
    format: z.literal("inflexa.ai/prov/trust/v1"),
    logKeys: z
        .array(
            z.object({
                publicKey: publicKeySchema,
                status: z.enum(["active", "retired", "lost", "compromised"]),
                since: z.iso.date(),
                custody: z.enum(["kms", "software"]),
            }),
        )
        .min(1)
        .refine((keys) => new Set(keys.map(({ publicKey }) => publicKey.x)).size === keys.length),
});

export type TrustFile = z.infer<typeof trustFileSchema>;

/** `field` is the path of the first wrong field, or empty when the text is not JSON. */
export type TrustFileError = { type: "trust-file"; field: string };

export function parseTrustFile(text: string): Result<TrustFile, TrustFileError> {
    let value: unknown;
    try {
        value = JSON.parse(text);
    } catch {
        return err({ type: "trust-file", field: "" });
    }
    const parsed = trustFileSchema.safeParse(value);
    return parsed.success ? ok(parsed.data) : err({ type: "trust-file", field: parsed.error.issues[0].path.join(".") });
}

/** The verifier key of one log. A checkpoint under a `compromised` key is not sufficient alone. */
export type LogKey = Omit<TrustFile["logKeys"][number], "publicKey"> & { vkey: Vkey };

/** The verifier keys of the log with this origin, in the order of the trust file. */
export function logKeysOf(trustFile: TrustFile, origin: string): Result<LogKey[], { type: "origin" }> {
    if (!originSchema.safeParse(origin).success) return err({ type: "origin" });
    return ok(trustFile.logKeys.map(({ publicKey, status, since, custody }) => ({ vkey: vkey(origin, publicKeyBytes(publicKey)), status, since, custody })));
}

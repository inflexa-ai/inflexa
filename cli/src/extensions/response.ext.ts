import type { ZodType } from "zod";

import { readPrefix } from "../lib/bytes.ts";

/** Default byte cap for {@link Response.jsonWith}: matches the model listing response bound. */
const MAX_JSON_RESPONSE_BYTES = 8 * 1024 * 1024;

declare global {
    interface Response {
        /**
         * Reads the response body as JSON up to `maxBytes` and validates it against a zod schema;
         * null on an oversized body, read/parse error, or schema mismatch, so callers can
         * surface the failure in their own typed error. The Response analog of
         * JSON.parseWith. Consumes the body (a Response is read-once), so use it
         * only where the raw text isn't also needed for diagnostics or a second
         * parse — read the body as text and use JSON.parseWith in that case.
         */
        jsonWith<T>(schema: ZodType<T>, maxBytes?: number): Promise<T | null>;
    }
}

Response.prototype.jsonWith = async function <T>(this: Response, schema: ZodType<T>, maxBytes: number = MAX_JSON_RESPONSE_BYTES): Promise<T | null> {
    try {
        const read = await readPrefix(this.body, maxBytes);
        return read.end === "whole" ? JSON.parseWith(read.text, schema) : null;
    } catch {
        return null;
    }
};

export {};

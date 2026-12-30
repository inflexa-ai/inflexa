import { z } from "zod";

const UuidSchema = z.guid();

/** The length comes first, because a failed parse is slow and a program in the sandbox can report many million folders. */
export function isUuid(id: string): boolean {
    return id.length === 36 && UuidSchema.safeParse(id).success;
}

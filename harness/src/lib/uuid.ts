import { z } from "zod";

export function isUuid(id: string): boolean {
    return z.guid().safeParse(id).success;
}

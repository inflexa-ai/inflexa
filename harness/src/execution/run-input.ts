import { z } from "zod";

import { ScopeSchema } from "../auth/scope.js";
import type { RunSession } from "../auth/types.js";

const RunFrameHolderSchema = z.looseObject({ scope: ScopeSchema, runFrame: z.looseObject({ runId: z.string() }) });

/** The session in the stored input of a run. The run authorizer minted it and DBOS serialized it, thus its shape holds. Its auth stays opaque. */
export const StoredRunSessionSchema = z.custom<RunSession>((value) => RunFrameHolderSchema.safeParse(value).success);

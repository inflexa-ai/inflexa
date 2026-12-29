import { okAsync } from "neverthrow";

import type { LookPorts } from "../gone-files.js";

/** A host whose files are never gone, and that starts no profile for a look. */
export const QUIET_LOOK: LookPorts = { findGoneKeys: () => okAsync([]), profileIndexRoots: () => okAsync(undefined) };

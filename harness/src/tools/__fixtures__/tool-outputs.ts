import { okAsync } from "neverthrow";

import type { ToolOutputStore } from "../../loop/tool-output.js";

/** A store that keeps nothing, for a test that composes a tool and reads no kept text. */
export const EMPTY_TOOL_OUTPUT_STORE: ToolOutputStore = { put: () => okAsync(undefined), get: () => okAsync(null) };

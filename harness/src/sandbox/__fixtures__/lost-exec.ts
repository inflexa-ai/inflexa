/** The execs that give no end of their command. */

import type { SandboxClient } from "../client.js";
import { runExec } from "../exec.js";

/** The machine takes the command and gives no end until the deadline. */
export const execPastDeadline: SandboxClient["exec"] = (ref, request, emit) =>
    runExec({ ...ref, execToken: "t" }, "wf:lost", request, emit, 0, {
        fetch: Object.assign(
            (_input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(new Response(null, { status: init?.method === "POST" ? 202 : 404 })),
            { preconnect: fetch.preconnect },
        ),
        isCancelled: () => Promise.resolve(false),
    });

/** The machine is from before the exec token, thus it takes no command. */
export const execWithNoToken: SandboxClient["exec"] = (ref, request, emit) =>
    runExec({ ...ref, execToken: undefined }, "wf:none", request, emit, 0, { isCancelled: () => Promise.resolve(false) });

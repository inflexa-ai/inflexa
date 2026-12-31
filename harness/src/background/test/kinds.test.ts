import { expect, test } from "bun:test";

import { defaultKindRegistry, renderItems } from "../../inbox/kinds.js";

test.each([
    ["call.interrupted", undefined],
    ["call.canceled", "deadline"],
    ["call.canceled", "user"],
])("%s (%s): the agent reads that the call can have made changes, before it calls the tool again", (kind, reason) => {
    const kinds = defaultKindRegistry();
    const payload = { callId: "c1", shortId: "a1", tool: "run_script", reason: reason ?? null };

    const [rendered] = renderItems(kinds, [{ ...kinds.itemOf(kind, { threadId: "t1", source: "call:c1", payload }), seq: 1, count: 1 }]);

    expect(rendered?.text).toEndWith("It has no result, and it can have made a part of its changes. Look at what it did before you call it again.");
});

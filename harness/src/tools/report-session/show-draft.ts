/** The report that a person reads while the agent edits: the saved view of the draft, the title of the thread, and the part. */

import { err, ok, type Result } from "neverthrow";

import type { AlsoWrite } from "../../lib/db-result.js";
import type { Logger } from "../../lib/logger.js";
import type { ThreadStore } from "../../memory/thread-store.js";
import type { RenderedView } from "../../state/report-session-state.js";
import type { ToolContext } from "../define-tool.js";
import type { ReportSessionStateGateway, SessionStateToken } from "../report-authoring/authoring-tools.js";

export type ShowDraftDeps = {
    readonly gateway: ReportSessionStateGateway;
    /** Names the report thread after the draft. Omitted, the thread keeps its title. */
    readonly threads?: Pick<ThreadStore, "setAutoTitle">;
    readonly logger: Logger;
};

export type ShownDraft = {
    readonly threadId: string;
    readonly rendered: RenderedView;
    /** The draft that the view shows, as the call loaded it. A draft that changed since then keeps its saved view. */
    readonly token: SessionStateToken;
    /** Runs in the transaction of the save, and its `err` rolls the save back. */
    readonly also?: AlsoWrite;
};

/**
 * Save the view of a finished draft, and tell each client. The save comes before the `data-report-rendered` part, thus
 * a client that reads the view on the part reads the new one. The error is the reason that nothing changed.
 */
export async function showDraft(deps: ShowDraftDeps, ctx: ToolContext, { threadId, rendered, token, also }: ShownDraft): Promise<Result<void, string>> {
    const saved = await deps.gateway.saveRenderedView(threadId, rendered, token, also);
    switch (saved.outcome) {
        case "stamped":
            break;
        case "conflict":
            return err("the draft changed while the call ran, thus preview it again");
        case "absent":
            return err("the session state row is absent");
        case "failed":
            return err(saved.detail);
    }

    // Before the part, thus a client that reads the thread list on the part reads the new title.
    const title = rendered.view.document.title.trim();
    if (deps.threads && title.length > 0) {
        const named = await deps.threads.setAutoTitle(threadId, title);
        if (named.isErr()) {
            deps.logger.warn("the report title did not reach the thread", { threadId, ...deps.logger.errorFields(named.error.cause) });
        }
    }

    // The part id is the id of the call, thus a rerun of the call gives the same part again.
    await ctx.emit({
        type: "data-report-rendered",
        data: { id: ctx.invocationId, renderedAt: new Date().toISOString(), title: rendered.view.document.title },
    });
    return ok(undefined);
}

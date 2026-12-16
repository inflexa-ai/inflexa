/**
 * The entry of a person into the run of another person through a message to its run agent. The launcher of a run
 * always enters. Another person enters only with a view that contains the view of the run, thus no person reaches a
 * wider view through the run of another person.
 */

import { ResultAsync } from "neverthrow";

import type { AgentSession } from "../auth/types.js";
import type { Logger } from "../lib/logger.js";
import { resolveProjectViewOf, viewContains, type ResolveProjectView } from "../workspace/project-view.js";
import { readRunOf } from "./run-agent-turn.js";

/** The text of the error result of a refused message. */
export const RUN_MESSAGE_REFUSED =
    "The run of another person reads data that your view does not hold, thus its run agent does not take your message. Ask the person who launched the run.";

/** Why the message of the person of `session` cannot reach the run agent of `runId`, or `undefined` when it can. */
export async function messageRefusalToRun(
    deps: { readonly resolveProjectView: ResolveProjectView; readonly logger: Logger },
    session: AgentSession,
    runId: string,
): Promise<string | undefined> {
    const { session: runSession } = await readRunOf(runId);
    if (runSession.identity.user === session.identity.user) return undefined;
    const views = await ResultAsync.combine([
        resolveProjectViewOf(deps.resolveProjectView, session, undefined, deps.logger),
        resolveProjectViewOf(deps.resolveProjectView, runSession, undefined, deps.logger),
    ]);
    // A view that cannot be read admits nothing: the harness never falls back to a narrower check.
    return views.match(
        ([own, ofRun]) => (viewContains(own, ofRun) ? undefined : RUN_MESSAGE_REFUSED),
        () => RUN_MESSAGE_REFUSED,
    );
}

import { analysisNameOfGoal, type ChatTurns, type MemoryPort, type OnTurnStarted } from "@inflexa-ai/harness";
import { ok } from "neverthrow";

import { nameAnalysisFromGoal } from "../../db/primary_mutation.ts";
import { isAnalysisNamePending } from "../../db/primary_query.ts";
import { getLogger } from "../../lib/log.ts";
import { str256 } from "../../lib/types.ts";

/** The parts of the runtime that give the end of a turn and the goal of an analysis. */
export type GoalNameRuntime = { readonly chatTurns: Pick<ChatTurns, "outcome">; readonly memory: Pick<MemoryPort, "readView"> };

/**
 * The turn-start hook that gives an analysis with no name of its own the name of its goal, one time, after the turn. The
 * hook sees each turn: a turn of a person, a wake turn, and a turn that a recovery continues before `runtime` settles. It
 * never delays or refuses the turn. A name of a person stays, also a rename that lands during the turn. After a failure,
 * the end of the next turn tries again.
 */
export function nameFromGoalAfterTurn(runtime: Promise<GoalNameRuntime>): OnTurnStarted {
    return ({ analysisId, turnId }) => {
        const warn = (err: unknown): void => getLogger("server").warn({ err, analysisId }, "could not name an analysis from its goal");
        const nameAfterEnd = async (): Promise<void> => {
            const { chatTurns, memory } = await runtime;
            await chatTurns.outcome(turnId);
            await memory
                .readView({ view: "catching-up", scope: { kind: "analysis", analysisId }, viewer: { userId: "local", orgId: "local" } })
                .andThen(({ goalChain }) =>
                    goalChain === null ? ok(0) : str256(analysisNameOfGoal(goalChain)).andThen((name) => nameAnalysisFromGoal(analysisId, name)),
                )
                .match(() => undefined, warn);
        };
        isAnalysisNamePending(analysisId).match((pending) => {
            if (pending) nameAfterEnd().catch(warn);
        }, warn);
    };
}

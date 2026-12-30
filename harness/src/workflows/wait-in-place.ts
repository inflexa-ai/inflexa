/**
 * The state of a wait in place (work-pause spec): the wait for a service of the host in a replay or inside a step, where
 * the workflow can record no pause.
 *
 * After a quiet time, the wait writes a row of `cortex_paused_work`, thus the list of the work shows it and a person can
 * try again, hold, and stop. It calls no function of DBOS. The waits of one workflow share one row, because a run starts
 * its steps side by side.
 *
 * The row holds the state of the wait, and the process keeps no copy of it. Thus a hold survives a restart, and a failed
 * write changes nothing.
 */

import { randomUUID } from "node:crypto";

import { err, ok, type Result, type ResultAsync } from "neverthrow";

import type { DbError } from "../lib/db-result.js";
import { DEFAULT_MAILBOX_POLL_MS, DEFAULT_MAILBOX_SLICE_MS } from "../runtime/mailbox.js";
import type { Querier } from "../state/db.js";
import {
    clearInPlaceWait,
    readInPlaceWait,
    recordInPlaceWait,
    type InPlaceRow,
    type InPlaceTopic,
    type PauseOwner,
    type PauseRecord,
} from "../state/paused-work.js";

/** A shorter outage shows nothing. */
export const DEFAULT_SHOW_WAIT_AFTER_MS = 60_000;

/** The interval of the reads of a wait that calls no function of DBOS. */
const IN_PLACE_POLL_MS = 2_000;

const FIRST_OUTAGE_DELAY_MS = 5_000;
const LAST_OUTAGE_DELAY_MS = 60_000;
/** The attempts of the first minute. */
const SHORT_OUTAGE_ATTEMPTS = 12;

/**
 * The delay before the next attempt of a workflow that waits out an outage where it can record no pause. An attempt is a
 * cheap read, thus the delays are shorter than those of the pause of a model request. After the first minute, the random
 * part keeps the workflows of a restart from one common attempt.
 */
export function outageDelayMs(attempt: number, random: () => number = Math.random): number {
    if (attempt < SHORT_OUTAGE_ATTEMPTS) return FIRST_OUTAGE_DELAY_MS;
    const longest = Math.min(LAST_OUTAGE_DELAY_MS, FIRST_OUTAGE_DELAY_MS * 2 ** (attempt - SHORT_OUTAGE_ATTEMPTS + 1));
    return longest * (0.5 + random() / 2);
}

/** The times of the waits that no row and no message ends. */
export type WaitTimes = {
    readonly outageDelayMs: (attempt: number) => number;
    readonly inPlacePollMs: number;
    /** The slice of the wait of a consumer for a method of its lease. */
    readonly mailboxSliceMs: number;
    readonly mailboxPollMs: number;
    /** The poll of a consumer that waits for its grant. */
    readonly grantPollMs: number;
};

export const DEFAULT_WAIT_TIMES: WaitTimes = {
    outageDelayMs: (attempt) => outageDelayMs(attempt),
    inPlacePollMs: IN_PLACE_POLL_MS,
    mailboxSliceMs: DEFAULT_MAILBOX_SLICE_MS,
    mailboxPollMs: DEFAULT_MAILBOX_POLL_MS,
    grantPollMs: 1_000,
};

/** The work that the row names. */
export type InPlaceWork = PauseOwner & Pick<PauseRecord, "workflowId" | "workId" | "workKind" | "waiter" | "threadId" | "userId">;

/** What the waits of one workflow share in the process. */
type SharedWait = {
    users: number;
    /** The start of the quiet time: the first delay of the waits. */
    sinceMs?: number;
    /**
     * The topics that the row can have: the one of the last look, and each one that a write gave it after that look. A
     * write can land and lose its answer, and the end of the wait must still delete the row.
     */
    topics: InPlaceTopic[];
    /** The count of the resumes. A resume that one wait takes is a resume of each wait of the workflow. */
    resumes: number;
    /** The last change of the row. A look reads the row and then writes it, thus the looks run one after the other. */
    last: Promise<unknown>;
};

const waits = new Map<string, SharedWait>();

const newTopic = (): InPlaceTopic => `in-place:${randomUUID()}`;

/** What the wait does after a look at its row: `go` starts the next attempt, `held` makes no attempt before the next look, and `wait` waits for its time. */
export type InPlaceLook = "go" | "held" | "wait";

export type InPlaceWait = {
    /**
     * Start to look at the row, and call the result until the wait ends. `outage` holds the end of the delay after an
     * outage, and its code. Absent: no outage came yet, and the look only takes the row that an earlier process left.
     */
    readonly look: (outage?: { readonly retryAtMs: number; readonly code: string }) => () => Promise<Result<InPlaceLook, DbError>>;
    /** End the use of the wait. The last user deletes the row. */
    readonly end: () => Promise<Result<void, DbError>>;
};

export function joinInPlaceWait(pool: Querier, work: InPlaceWork, showAfterMs: number): InPlaceWait {
    const { workflowId } = work;
    const shared: SharedWait = waits.get(workflowId) ?? { users: 0, topics: [], resumes: 0, last: Promise.resolve() };
    waits.set(workflowId, shared);
    shared.users += 1;

    const inTurn = <T>(change: () => Promise<T>): Promise<T> => {
        const changed = shared.last.then(change);
        shared.last = changed.catch(() => undefined);
        return changed;
    };

    /** Write the row over the one that the look saw. False: a stop, a recorded pause, or another process came first. */
    const write = (seen: InPlaceRow | undefined, row: Omit<InPlaceRow, "message">, retryAtMs?: number): ResultAsync<boolean, DbError> => {
        shared.topics.push(row.topic);
        return recordInPlaceWait(
            pool,
            {
                ...work,
                ...row,
                // The clients draw the long delays of a recorded pause from the attempt. A delay in place is at most 1 minute.
                attempt: 0,
                retryAt: retryAtMs === undefined ? undefined : new Date(retryAtMs).toISOString(),
            },
            seen,
        );
    };

    return {
        look: (outage) => {
            const { resumes } = shared;
            let shown = false;
            const lookOnce = async (): Promise<Result<InPlaceLook, DbError>> => {
                if (shared.resumes !== resumes) return ok("go");
                const read = await readInPlaceWait(pool, workflowId);
                if (read.isErr()) return err(read.error);
                const row = read.value;
                shared.topics = row === undefined ? [] : [row.topic];
                if (row?.message === "resume") {
                    // The message stays in its table, thus the next hold and the next resume need a new topic.
                    return await write(row, { topic: newTopic(), state: "retrying", pausedAt: row.pausedAt, cause: row.cause }, Date.now()).map((written) => {
                        // The row changed after the read, thus only the next look can tell.
                        if (!written) return "held";
                        shared.resumes += 1;
                        return "go";
                    });
                }
                if (row?.state === "paused") return ok("held");
                if (row?.message === "hold")
                    return await write(row, { topic: row.topic, state: "paused", pausedAt: row.pausedAt, cause: row.cause }).map(() => "held");
                if (outage === undefined || shown) return ok("wait");
                shared.sinceMs ??= Date.now();
                if (row === undefined && Date.now() - shared.sinceMs < showAfterMs) return ok("wait");
                const { topic, pausedAt } = row ?? { topic: newTopic(), pausedAt: new Date(shared.sinceMs).toISOString() };
                return await write(row, { topic, state: "retrying", pausedAt, cause: { kind: "host", reason: outage.code } }, outage.retryAtMs).map(
                    (written) => {
                        shown = written;
                        // The row that the look saw changed, for example to a hold. With no row, a recorded pause can refuse the
                        // write for its whole time, and only an attempt that passes lets the workflow come back to that pause.
                        return written || row === undefined ? "wait" : "held";
                    },
                );
            };
            return () => inTurn(lookOnce);
        },
        end: () =>
            inTurn(async () => {
                shared.users -= 1;
                if (shared.users > 0) return ok(undefined);
                shared.sinceMs = undefined;
                const { topics } = shared;
                const cleared = topics.length === 0 ? ok(undefined) : await clearInPlaceWait(pool, { workflowId, topics });
                // A wait that joined during the delete keeps the entry.
                if (shared.users === 0) waits.delete(workflowId);
                return cleared;
            }),
    };
}

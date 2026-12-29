/**
 * What a look at an index root asks of the host after its listing (file-key and index-root-data-profile specs): which of
 * the files that left are gone, and the profiles of the other index roots whose words started to wait.
 */

import { ok, type Result, type ResultAsync } from "neverthrow";

import type { AgentSession } from "../auth/types.js";
import type { Connectable, DbError } from "../lib/db-result.js";
import { deliverNotice, type NoticeFailure } from "../lib/hooks.js";
import type { Logger } from "../lib/logger.js";
import type { Querier } from "../state/db.js";
import { readWaitingIndexRoots } from "../state/index-root-profiles.js";
import { readListedPage, type StoredListedFile } from "../state/listed-files.js";
import { eraseGoneKeys, readKeysToAsk } from "../state/unlisted-keys.js";
import type { FindGoneKeys } from "../workspace/host-files.js";

/**
 * A notice: a file left these open index roots for a protected one, thus their words wait for a new profile. The host
 * starts the profile of each one, and a second call for the same index root is safe. `session` is that of the look.
 */
export type ProfileIndexRoots = (request: { readonly session: AgentSession; readonly indexRootIds: readonly string[] }) => ResultAsync<void, NoticeFailure>;

/** What each look asks of the host. */
export type LookPorts = { readonly findGoneKeys: FindGoneKeys; readonly profileIndexRoots: ProfileIndexRoots };

type AfterLookDeps = LookPorts & { readonly pool: Querier & Connectable; readonly logger: Logger };

/**
 * Ask the host about each file that left the index root, and erase what the harness knows about those that are gone. A
 * failure is logged and changes nothing: the keys stay, and the next look asks again.
 */
async function eraseGoneFiles({ pool, findGoneKeys, logger }: AfterLookDeps, session: AgentSession, indexRootId: string): Promise<void> {
    let erased = 0;
    let after: string | null = null;
    for (;;) {
        const page: Awaited<ReturnType<typeof readKeysToAsk>> = await readKeysToAsk(pool, indexRootId, after);
        if (page.isErr()) {
            logger.error("the keys of the files that left did not read", logger.errorFields(page.error));
            return;
        }
        const keys = page.value;
        const last = keys.at(-1);
        if (last === undefined) break;
        const answer = await findGoneKeys({ organizationId: session.identity.org }, keys);
        if (answer.isErr()) {
            logger.warn("the host did not say which files are gone, thus the next look asks again", logger.errorFields(answer.error));
            return;
        }
        const gone = new Set(answer.value);
        const done = await eraseGoneKeys(
            pool,
            indexRootId,
            keys.filter((key) => gone.has(key)),
        );
        if (done.isErr()) {
            logger.error("the facts of the gone files stay", logger.errorFields(done.error));
            return;
        }
        erased += done.value;
        after = last;
    }
    if (erased > 0) logger.info("the facts of the gone files are erased", { erased });
}

/**
 * The keys of the listed files of an index root, when the host calls each file gone. A file with no key, a key that the
 * host does not call gone, and a host that does not answer each give `null`, because a drive that is not mounted lists no
 * file either.
 */
export async function goneKeysOfEmptied(
    { pool, findGoneKeys, logger }: AfterLookDeps,
    session: AgentSession,
    indexRootId: string,
): Promise<Result<ReadonlySet<string> | null, DbError>> {
    const all = new Set<string>();
    let after: string | null = null;
    for (;;) {
        const page: Result<StoredListedFile[], DbError> = await readListedPage(pool, indexRootId, after);
        if (page.isErr()) return page.map(() => null);
        const last = page.value.at(-1);
        if (last === undefined) return ok(after === null ? null : all);
        const keys = [...new Set(page.value.flatMap(({ fileKey }) => fileKey ?? []))];
        if (page.value.some(({ fileKey }) => fileKey === null)) return ok(null);
        const answer = await findGoneKeys({ organizationId: session.identity.org }, keys);
        if (answer.isErr()) {
            logger.warn("the host did not say whether the files of an empty drive are gone, thus they stay", logger.errorFields(answer.error));
            return ok(null);
        }
        const gone = new Set(answer.value);
        if (!keys.every((key) => gone.has(key))) return ok(null);
        for (const key of keys) all.add(key);
        after = last.path;
    }
}

/** Name the index roots whose words started to wait for this one to the host. A failure is logged, and the next look names them again. */
async function tellWaitingIndexRoots({ pool, profileIndexRoots, logger }: AfterLookDeps, session: AgentSession, indexRootId: string): Promise<void> {
    const waiting = await readWaitingIndexRoots(pool, indexRootId);
    if (waiting.isErr()) {
        logger.error("the index roots whose words wait did not read", logger.errorFields(waiting.error));
        return;
    }
    if (waiting.value.length === 0) return;
    await deliverNotice(logger, "profileIndexRoots", profileIndexRoots({ session, indexRootIds: waiting.value }));
}

/** The end of each look at an index root. It never fails the look. */
export async function askAfterLook(deps: AfterLookDeps, session: AgentSession, indexRootId: string): Promise<void> {
    await eraseGoneFiles(deps, session, indexRootId);
    await tellWaitingIndexRoots(deps, session, indexRootId);
}

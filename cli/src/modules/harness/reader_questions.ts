import type { BigIntStats } from "node:fs";
import { basename } from "node:path";

import { diskVersionOf, openBelow } from "@inflexa-ai/harness/workspace/confined-open.js";
import type { AskDataReader, DataReaderFault, DataReaderRead } from "@inflexa-ai/harness/workspace/data-reader.js";
import { hostDirectoryOf, type DiskRootsDeps } from "@inflexa-ai/harness/workspace/disk-roots.js";
import { err, ResultAsync, type Result } from "neverthrow";

import { getLogger } from "../../lib/log.ts";
import type { OpenFile } from "../../server/routes/files.ts";

/** Ask one read about an open file, whose stat is `facts`. The reader sees the file as `name`. */
export type AskOpenFile = (
    file: { readonly handle: OpenFile; readonly facts: BigIntStats; readonly name: string },
    read: DataReaderRead,
    signal: AbortSignal,
) => Promise<Result<unknown, DataReaderFault>>;

/** The cause can name a path of this machine, thus it goes to the log and not to the agent. */
function unreadable(cause: unknown): Result<never, DataReaderFault> {
    getLogger("reader").warn({ err: cause }, "a question of an agent could not read its file");
    return err({ type: "unavailable", message: "The file could not be read." });
}

/** The data reader of the harness over the files of this disk. The open obeys the same confinement as each read of the harness. */
export function askReaderOnDisk(roots: DiskRootsDeps, ask: AskOpenFile): AskDataReader {
    const answerOf = async (...[session, { root, file, read, signal }]: Parameters<AskDataReader>): Promise<Result<unknown, DataReaderFault>> => {
        const directory = await hostDirectoryOf(roots, session, root);
        const opened = await openBelow(directory, file.path, "file", async ({ handle }): Promise<Result<unknown, DataReaderFault>> => {
            const facts = await handle.stat({ bigint: true });
            if (diskVersionOf(facts) !== file.version) return err({ type: "changed" });
            const answer = await ask({ handle, facts, name: basename(file.path) }, read, signal);
            // A write in place after the last range of the reader can leave numbers of two versions in the answer.
            const after = await handle.stat({ bigint: true });
            return diskVersionOf(after) === file.version ? answer : err({ type: "changed" });
        });
        return opened.match(
            (outcome) => (outcome.kind === "ok" ? outcome.value : err({ type: outcome.kind })),
            (error) => unreadable(error.cause),
        );
    };
    return (session, question) => new ResultAsync(answerOf(session, question).catch(unreadable));
}

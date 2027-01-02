import type { BigIntStats } from "node:fs";
import { basename, posix } from "node:path";

import { diskVersionOf, openBelow } from "@inflexa-ai/harness/workspace/confined-open.js";
import type { AskDataReader, DataReaderFault, DataReaderFile, DataReaderRead } from "@inflexa-ai/harness/workspace/data-reader.js";
import { hostDirectoryOf, type DiskRootsDeps } from "@inflexa-ai/harness/workspace/disk-roots.js";
import { err, ResultAsync, type Result } from "neverthrow";

import { getLogger } from "../../lib/log.ts";
import type { OpenFile } from "../../server/routes/files.ts";

/** An open file, whose stat is `facts`. The reader sees it as `grantPath` when given, else the basename of `name`. */
export type AskedFile = { readonly handle: OpenFile; readonly facts: BigIntStats; readonly name: string; readonly grantPath?: string };

/** Some open files, in the order of the contract of the reader. */
export type AskedFiles = readonly [AskedFile, ...AskedFile[]];

/** Ask one read about some open files. */
export type AskOpenFiles = (files: AskedFiles, read: DataReaderRead, signal: AbortSignal) => Promise<Result<unknown, DataReaderFault>>;

/** The cause can name a path of this machine, thus it goes to the log and not to the agent. */
function unreadable(cause: unknown): Result<never, DataReaderFault> {
    getLogger("reader").warn({ err: cause }, "a question of an agent could not read its file");
    return err({ type: "unavailable", message: "The file could not be read." });
}

/** The most files of a question that does not wait for its turn. */
const FEW_FILES = 8;

/** The data reader of the harness over the files of this disk. The open obeys the same confinement as each read of the harness. */
export function askReaderOnDisk(roots: DiskRootsDeps, ask: AskOpenFiles): AskDataReader {
    // A series holds an open file for each slice, up to 1,000. Two of them at the same time can take all open files of the process.
    let turn: Promise<unknown> = Promise.resolve();
    const inTurn = <T>(use: () => Promise<T>): Promise<T> => {
        const mine = turn.then(use);
        turn = mine.catch(() => undefined);
        return mine;
    };
    const answerOf = async (...[session, { files, read, signal }]: Parameters<AskDataReader>): Promise<Result<unknown, DataReaderFault>> => {
        const [first, ...others] = files;
        const baseDir = others.length > 0 ? posix.dirname(first.path) : ".";
        const basePrefix = baseDir === "." ? "" : `${baseDir}/`;
        const grantPathOf = (path: string): string | undefined => {
            if (others.length === 0) return undefined;
            if (basePrefix === "") return path.includes("/") ? path : undefined;
            return path.startsWith(basePrefix) ? path.slice(basePrefix.length) : undefined;
        };
        /** Open the file, and use it while `use` runs. It gives no answer when the file is at another version before or after it. */
        const withFile = async (
            { root, path, version }: DataReaderFile,
            use: (file: AskedFile) => Promise<Result<unknown, DataReaderFault>>,
        ): Promise<Result<unknown, DataReaderFault>> => {
            const directory = await hostDirectoryOf(roots, session, root);
            const opened = await openBelow(directory, path, "file", async ({ handle }): Promise<Result<unknown, DataReaderFault>> => {
                const facts = await handle.stat({ bigint: true });
                if (diskVersionOf(facts) !== version) return err({ type: "changed" });
                const grantPath = grantPathOf(path);
                const answer = await use(
                    grantPath === undefined ? { handle, facts, name: basename(path) } : { handle, facts, name: basename(path), grantPath },
                );
                // A write in place after the last range of the reader can leave numbers of two versions in the answer.
                const after = await handle.stat({ bigint: true });
                return diskVersionOf(after) === version ? answer : err({ type: "changed" });
            });
            return opened.match(
                (outcome) => (outcome.kind === "ok" ? outcome.value : err({ type: outcome.kind })),
                (error) => unreadable(error.cause),
            );
        };
        // Each file stays open until the answer is there, thus the open of one is inside of the open of the one before.
        const withOthers = (opened: AskedFiles): Promise<Result<unknown, DataReaderFault>> => {
            const next = others[opened.length - 1];
            return next === undefined ? ask(opened, read, signal) : withFile(next, (file) => withOthers([...opened, file]));
        };
        return withFile(first, (file) => withOthers([file]));
    };
    return (session, question) => {
        const answer = async (): Promise<Result<unknown, DataReaderFault>> =>
            question.signal.aborted ? err({ type: "busy", message: "The question ended before its turn." }) : answerOf(session, question);
        return new ResultAsync((question.files.length > FEW_FILES ? inTurn(answer) : answer()).catch(unreadable));
    };
}

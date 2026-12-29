/** A stand-in for the data reader of a host, for the tests of the tools that ask it. */

import { err, ok, ResultAsync, type Result } from "neverthrow";

import { makeSession } from "../../../providers/__fixtures__/session.js";
import { memoryHost } from "../../../workspace/__fixtures__/read-access.js";
import type { AskDataReader, DataReaderFault, DataReaderQuestion } from "../../../workspace/data-reader.js";
import { EMPTY_PROJECT_VIEW } from "../../../workspace/project-view.js";
import { createReadAccess } from "../../../workspace/read-access.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import type { ToolContext } from "../../define-tool.js";
import type { DataReaderToolDeps, DataReaderToolOpts } from "../data-reader-tool.js";

export type Answer = (question: DataReaderQuestion) => Result<unknown, DataReaderFault>;

export const QUICK: DataReaderToolOpts = { busyLimitMs: 50, retryMs: 1, callLimitMs: 5_000 };

export function reader(answer: Answer): { readonly ask: AskDataReader; readonly asked: DataReaderQuestion[] } {
    const asked: DataReaderQuestion[] = [];
    return {
        asked,
        ask: (_session, question) => {
            asked.push(question);
            return new ResultAsync(Promise.resolve(answer(question)));
        },
    };
}

/** A reader that gives each kind of read its one answer, and knows no other read of the file. */
export const answersOf =
    (answers: Readonly<Record<string, unknown>>): Answer =>
    ({ read }) =>
        answers[read.kind] === undefined ? err({ type: "not_found" }) : ok(answers[read.kind]);

/** The files that the session can read, each with its version. */
export function depsOver(ask: AskDataReader, versions: Readonly<Record<string, string>>): DataReaderToolDeps {
    const { host } = memoryHost(Object.fromEntries(Object.keys(versions).map((path) => [path, "0123456789"])), versions);
    return { askDataReader: ask, readAccess: createReadAccess({ files: host, resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW) }) };
}

export function ctx(): ToolContext {
    return { ...makeToolContext().ctx, session: makeSession({ scope: { kind: "analysis", analysisId: "analysis-001", projectId: "p1", threadId: "t1" } }) };
}

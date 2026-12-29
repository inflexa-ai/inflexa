/**
 * The data reader answers questions about a file beside the data, thus the bytes of a large file never reach the harness.
 *
 * `images/data-reader/CONTRACT.md` has the forms of the reads and of the answers. The harness asks through one port. The
 * host behind it checks the right of the person, signs the grant for the file, and sends the read.
 */

import { err, ok, Result, type ResultAsync } from "neverthrow";
import { z } from "zod";

import type { RowCondition } from "../contracts/view.js";
import { parseJsonAs } from "../lib/parse-json.js";
import type { FileAtVersion, ReadRoot } from "./host-files.js";
import type { ViewSession } from "./project-view.js";

type MapCondition = Extract<RowCondition, { map: string }>;
type WithoutSaved<Region> = Region extends unknown ? Omit<Region, "saved"> : never;
/** A condition as the reader takes it: a shape has no mark of a saved region. */
export type DataReaderFilter = Exclude<RowCondition, MapCondition> | (Omit<MapCondition, "region"> & { readonly region: WithoutSaved<MapCondition["region"]> });

/** The reads of the contract that give JSON about a file with rows. */
export type DataReaderRead =
    | { readonly kind: "facts" }
    | { readonly kind: "features"; readonly text: string }
    | {
          readonly kind: "aggregate";
          /** The name of the table in the facts, or null for a file of cells. */
          readonly table: string | null;
          readonly by: string | null;
          readonly measures: readonly string[];
          readonly filters: readonly DataReaderFilter[];
          readonly part: number;
      };

export type DataReaderFault =
    /** The file is not at the asked version any more. */
    | { readonly type: "changed" }
    /** The host does not serve the file to this session. */
    | { readonly type: "out_of_scope" }
    /** The file has no such name, or the host has no such file. */
    | { readonly type: "not_found" }
    | { readonly type: "bad_request" }
    | { readonly type: "too_large" }
    | { readonly type: "unsupported" }
    /** A new try can give an answer. `message` is for a person. */
    | { readonly type: "busy"; readonly message: string }
    | { readonly type: "unavailable"; readonly message: string };

export type DataReaderQuestion = {
    readonly root: ReadRoot;
    readonly file: FileAtVersion;
    readonly read: DataReaderRead;
    readonly signal: AbortSignal;
};

/**
 * Ask one read about a file that `ReadAccess` decided. The value is the JSON of the answer, and the caller parses it.
 *
 * The host decides the right of the person again at each question, because a person can lose it between two parts. An `ok` answer
 * is about the asked version only: a host whose files can change in place checks the version after the read too.
 */
export type AskDataReader = (session: ViewSession, question: DataReaderQuestion) => ResultAsync<unknown, DataReaderFault>;

/** The body of a request to the reader. A read over groups uses no limit, and the contract asks for one. */
export function dataReaderBody(grant: string, read: DataReaderRead): string {
    return JSON.stringify({ grant, limit: 1, read });
}

const ReaderErrorSchema = z.object({ error: z.string() });

/** The answer of the reader to a request with {@link dataReaderBody}. It rejects when the body of the answer breaks off. */
export async function dataReaderAnswer(response: Response): Promise<Result<unknown, DataReaderFault>> {
    const text = await response.text();
    if (response.ok) return ok(parseJsonAs(text, z.looseObject({})));
    const error = errorOf(text) ?? `status ${response.status}`;
    switch (error) {
        case "file_changed":
            return err({ type: "changed" });
        case "not_found":
        case "bad_request":
        case "unsupported":
            return err({ type: error });
        case "too-large":
            return err({ type: "too_large" });
        case "busy":
        case "storage_failed":
        case "grant_expired":
            return err({ type: "busy", message: "The data reader is busy." });
        default:
            return err({ type: "unavailable", message: `The data reader refused the read (${error}).` });
    }
}

/** The error that the reader names. A gateway between can answer with no JSON. */
function errorOf(text: string): string | undefined {
    const parsed = Result.fromThrowable(() => parseJsonAs(text, ReaderErrorSchema))();
    return parsed.isOk() ? parsed.value.error : undefined;
}

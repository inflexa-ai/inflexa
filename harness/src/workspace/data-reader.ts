/**
 * The data reader answers questions about a file beside the data, thus the bytes of a large file never reach the harness.
 *
 * `images/data-reader/CONTRACT.md` has the forms of the reads and of the answers. The harness asks through one port. The
 * host behind it checks the right of the person, signs the grant for the file, and sends the read.
 */

import { err, ok, Result, type ResultAsync } from "neverthrow";
import { z } from "zod";

import type { RegionPair, RegionPlace } from "../contracts/file-regions.js";
import type { RowCondition } from "../contracts/view.js";
import { parseJsonAs } from "../lib/parse-json.js";
import type { FileAtVersion, ReadRoot } from "./host-files.js";
import type { ViewSession } from "./project-view.js";

export type VolumeRegionPlace = Extract<RegionPlace, { kind: "volume" }>;

type MapCondition = Extract<RowCondition, { map: string }>;
type OneShape<Region> = Region extends unknown ? Omit<Region, "saved" | "moreOutlines"> : never;
/** A shape as the reader takes it: with no mark of a saved region, and with one outline. */
export type DataReaderShape = OneShape<MapCondition["region"]>;
export type DataReaderFilter = Exclude<RowCondition, MapCondition> | (Omit<MapCondition, "region"> & { readonly region: DataReaderShape });

/** Some bases of a sequence of a genome. They count from 1, and both ends are in it. */
export type GenomePlace = { readonly sequence: string; readonly from: number; readonly to: number };

/** The reads of the contract that an agent uses. Each one gives JSON. */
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
      }
    | {
          readonly kind: "trace";
          readonly ranges: readonly RegionPair[];
          readonly level: number;
          readonly time: RegionPair | null;
          readonly precursor: RegionPair | null;
          readonly windows: number;
      }
    | { readonly kind: "pairs"; readonly resolution: number; readonly parts: readonly { readonly x: RegionPair; readonly y: RegionPair }[] }
    | { readonly kind: "coverage"; readonly places: readonly GenomePlace[]; readonly quality: number; readonly depth: number }
    /** `listed` is the most variants that the answer names. */
    | { readonly kind: "variants"; readonly places: readonly GenomePlace[]; readonly samples: readonly string[]; readonly listed: number }
    | {
          readonly kind: "volume";
          /** The last file of the question is a mask. */
          readonly mask: boolean;
          readonly shape: Pick<VolumeRegionPlace, "plane" | "corners" | "through"> | null;
          readonly by: "label" | "piece";
          readonly labels: readonly number[];
      }
    | {
          readonly kind: "measure";
          readonly image: string;
          readonly plane: number;
          readonly time: number;
          readonly channels: readonly number[];
          /** In pixels of the full image, as the widths of the objects. */
          readonly shape: DataReaderShape;
          readonly exclude: boolean;
          readonly objects: { readonly channel: number; readonly width: readonly [number, number]; readonly dark: boolean } | null;
          readonly part: number;
      };

export type DataReaderFault =
    /** A file is not at the asked version any more. */
    | { readonly type: "changed" }
    /** The host does not serve a file to this session. */
    | { readonly type: "out_of_scope" }
    /** The file has no such name, or the host has no such file. */
    | { readonly type: "not_found" }
    | { readonly type: "bad_request" }
    | { readonly type: "too_large" }
    | { readonly type: "unsupported" }
    /** A new try can give an answer. `message` is for a person. */
    | { readonly type: "busy"; readonly message: string }
    | { readonly type: "unavailable"; readonly message: string };

/** The most files of one question, as the contract of the reader has it. */
export const MAX_DATA_READER_FILES = 1_000;

export type DataReaderFile = FileAtVersion & { readonly root: ReadRoot };

export type DataReaderQuestion = {
    /**
     * The file, and then the other ones that the read needs, in the order of the contract: the index of a genome file, the slices of a
     * series, a mask. Each has its own root, because a mask of a run can be about a scan of the project.
     */
    readonly files: readonly [DataReaderFile, ...DataReaderFile[]];
    readonly read: DataReaderRead;
    readonly signal: AbortSignal;
};

/**
 * Ask one read about files that `ReadAccess` decided. The value is the JSON of the answer, and the caller parses it.
 *
 * The host decides the right of the person again at each question, because a person can lose it between two parts. An `ok` answer
 * is about the asked versions only: a host whose files can change in place checks each version after the read too.
 */
export type AskDataReader = (session: ViewSession, question: DataReaderQuestion) => ResultAsync<unknown, DataReaderFault>;

/** The body of a request to the reader. Only the variants have a limit, and the contract asks for one in each request. */
export function dataReaderBody(grant: string, read: DataReaderRead): string {
    if (read.kind !== "variants") return JSON.stringify({ grant, limit: 1, read });
    const { listed, ...asked } = read;
    return JSON.stringify({ grant, limit: listed, read: asked });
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

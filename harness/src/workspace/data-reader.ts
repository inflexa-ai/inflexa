/**
 * The data reader answers questions about a file beside the data, thus the bytes of a large file never reach the harness.
 *
 * `images/data-reader/CONTRACT.md` has the forms of the reads and of the answers. The harness asks through one port. The
 * host behind it checks the right of the person, signs the grant for the file, and sends the read.
 */

import { err, ok, Result, type ResultAsync } from "neverthrow";
import { z } from "zod";

import type { RegionPair, RegionPlace, RegionPoint } from "../contracts/file-regions.js";
import type { RowCondition } from "../contracts/view.js";
import { parseJsonAs } from "../lib/parse-json.js";
import { readBytesUpTo } from "../lib/read-body.js";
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

/** `limit` is the most cells of the answer. All reads with one limit give the same cells in the same order. */
type CellsRead = { readonly limit: number } & (
    | { readonly kind: "map"; readonly map: string }
    | { readonly kind: "column"; readonly column: string }
    | { readonly kind: "feature"; readonly feature: string; readonly part: number }
);

/** The reads of the contract that an agent uses. */
export type DataReaderRead =
    /** `limit` is the one of the reads of cells that come after it, because the count of the parts of a gene depends on it. */
    | { readonly kind: "facts"; readonly limit?: number }
    | { readonly kind: "features"; readonly text: string }
    | { readonly kind: "rows"; readonly table: string; readonly columns: readonly number[]; readonly from: number; readonly count: number }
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
          readonly kind: "alterations";
          readonly table: "";
          readonly sample: string;
          readonly gene: string;
          readonly value: string;
          readonly tracks: readonly string[];
          /** Null: the `most` genes with the most altered samples. */
          readonly genes: readonly string[] | null;
          readonly most: number;
          readonly filters: readonly DataReaderFilter[];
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
      }
    | {
          readonly kind: "picture";
          readonly image: string;
          readonly plane: number;
          readonly time: number;
          /** In pixels of the full image, or null for the whole image. */
          readonly box: { readonly x: RegionPair; readonly y: RegionPair } | null;
          /** None for an image of colors. A null range comes from the values of the image. */
          readonly channels: readonly { readonly channel: number; readonly color: string; readonly range: RegionPair | null; readonly ground: boolean }[];
      }
    | {
          readonly kind: "slice";
          readonly plane: VolumeRegionPlace["plane"];
          /** The number of the slice, a point on it in mm of the patient, or null for the middle one. */
          readonly at: number | RegionPoint | null;
          readonly window: RegionPair | null;
      }
    | CellsRead;

export const ReadSampleSchema = z.object({
    count: z.int().min(0).max(100_000),
    truncated: z.boolean(),
    qualityPositions: z.int().positive().optional().describe("The number of positions in the quality table when it omits later positions."),
});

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

/** The answer of a read whose numbers come as bytes. */
export type DataReaderBytes = { readonly type: typeof BYTES_TYPE; readonly bytes: Uint8Array };
const BYTES_TYPE = "application/octet-stream";
/** The reader stops at 5,000,000 bytes. */
const MAX_ANSWER_BYTES = 6 * 1024 * 1024;

/**
 * Ask one read about files that `ReadAccess` decided. The value is the JSON of the answer, or {@link DataReaderBytes}, and the caller parses it.
 *
 * The host decides the right of the person again at each question, because a person can lose it between two parts. An `ok` answer
 * is about the asked versions only: a host whose files can change in place checks each version after the read too.
 */
export type AskDataReader = (session: ViewSession, question: DataReaderQuestion) => ResultAsync<unknown, DataReaderFault>;

/** The body of a request to the reader. The contract asks for a limit in each request, and only some reads use it. */
export function dataReaderBody(grant: string, read: DataReaderRead): string {
    if (read.kind === "variants") {
        const { listed, ...asked } = read;
        return JSON.stringify({ grant, limit: listed, read: asked });
    }
    if (read.kind === "facts" || read.kind === "map" || read.kind === "column" || read.kind === "feature") {
        const { limit = 1, ...asked } = read;
        return JSON.stringify({ grant, limit, read: asked });
    }
    return JSON.stringify({ grant, limit: 1, read });
}

const ReaderErrorSchema = z.object({ error: z.string() });

/** The answer of the reader to a request with {@link dataReaderBody}. It rejects when the body of the answer breaks off. */
export async function dataReaderAnswer(response: Response): Promise<Result<unknown, DataReaderFault>> {
    const type = response.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase();
    const isBytes = response.ok && type === BYTES_TYPE;
    if (!isBytes && type !== "application/json") {
        await response.body?.cancel();
        return err({ type: "unavailable", message: `The data reader gave no answer of its contract (status ${response.status}).` });
    }
    const { bytes, whole } = await readBytesUpTo(response, MAX_ANSWER_BYTES);
    if (!whole) return err({ type: "too_large" });
    if (isBytes) return ok({ type: BYTES_TYPE, bytes } satisfies DataReaderBytes);
    const text = bytes.toString("utf8");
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

/** The error that the reader names. A gateway between can answer with other JSON. */
function errorOf(text: string): string | undefined {
    const parsed = Result.fromThrowable(() => parseJsonAs(text, ReaderErrorSchema))();
    return parsed.isOk() ? parsed.value.error : undefined;
}
